// nbstore may be in a SharedWorker. Never transfer callbacks or a live Y.Doc.
type Request = {
  workspace: string;
  docId: string;
  blockId: string;
  blobId?: string;
};
type Block = {
  get(field: 'blockId' | 'blob'): string | string[] | undefined;
  insert(field: 'content', value: string): void;
};
const scalar = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;
const name = 'affine-ext:index:1';
// An indexer can outlive every renderer (including in safe mode). Probe once
// per second while nobody answers, instead of timing out once per document.
const unanswered = new Map<string, number>();
// The worker can run while the renderer is busy opening a PDF or a large
// editor. Once a provider has answered, give it time to receive the message.
// The callback budget itself stays short and independent of renderer load.
const available = new Set<string>();

function remember(workspace: string) {
  if (available.size >= 128) {
    available.clear();
  }
  available.add(workspace);
  unanswered.delete(workspace);
}
let indexer: BroadcastChannel | undefined;
type Reply = { key: string; empty?: boolean; results?: string[][] };
const pending = new Map<string, (reply: Reply) => void>();

export function listen(
  workspace: () => string | undefined,
  providers: () => ((...args: unknown[]) => unknown)[]
) {
  if (typeof BroadcastChannel === 'undefined') {
    return () => {};
  }
  const channel = new BroadcastChannel(name);
  const announce = () => {
    const id = workspace();
    if (id && providers().length) {
      channel.postMessage({ available: id });
    }
  };
  announce();
  channel.onmessage = async ({ data }) => {
    if (data?.workspace !== workspace() || !Array.isArray(data.requests)) {
      return;
    }
    const callbacks = providers();
    if (!callbacks.length) {
      channel.postMessage({ key: data.key, empty: true });
      return;
    }
    const requests: Request[] = data.requests;
    const results = requests.map((): string[] => []);
    // Send completed contributions even if another provider never settles.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(resolve, 60);
    });
    const complete = Promise.allSettled(
      requests.flatMap((r, i) =>
        callbacks.map(async fn => {
          const text = await fn({ ...r });
          if (typeof text === 'string' && text) {
            results[i].push(text.slice(0, 100000));
          }
        })
      )
    );
    await Promise.race([complete, deadline]);
    clearTimeout(timer);
    if (!closed && data.workspace === workspace()) {
      channel.postMessage({ key: data.key, results });
    }
  };
  let closed = false;
  const stop = () => {
    closed = true;
    channel.close();
  };
  return Object.assign(stop, { announce });
}

export async function addPluginContent(
  workspace: string,
  docId: string,
  blocks: Block[]
) {
  if (
    !blocks.length ||
    typeof BroadcastChannel === 'undefined' ||
    typeof indexedDB === 'undefined'
  ) {
    return;
  }
  if (!indexer) {
    indexer = new BroadcastChannel(name);
    indexer.onmessage = ({ data }) => {
      if (typeof data?.available === 'string') {
        remember(data.available);
      } else if (typeof data?.key === 'string') {
        pending.get(data.key)?.(data);
      }
    };
  }
  if ((unanswered.get(workspace) ?? 0) > Date.now()) {
    return;
  }
  const channel = indexer;
  const key = globalThis.crypto?.randomUUID?.() ?? String(Math.random());
  try {
    const requests = blocks.map(b => ({
      workspace,
      docId,
      blockId: scalar(b.get('blockId')),
      blobId: scalar(b.get('blob')),
    }));
    await new Promise<void>(resolve => {
      let timer = setTimeout(absent, available.has(workspace) ? 2500 : 500);
      function absent() {
        available.delete(workspace);
        if (unanswered.size >= 128) {
          unanswered.clear();
        }
        unanswered.set(workspace, Date.now() + 1000);
        resolve();
      }
      pending.set(key, data => {
        if (data.empty) {
          // A second renderer may have providers for this same workspace.
          if (available.has(workspace)) {
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(absent, 80);
          return;
        }
        if (!Array.isArray(data.results)) {
          return;
        }
        const results = data.results;
        remember(workspace);
        blocks.forEach((b, i) => {
          const texts = results[i];
          if (Array.isArray(texts)) {
            for (const text of texts) {
              if (typeof text === 'string' && text) {
                b.insert('content', text);
              }
            }
          }
        });
        clearTimeout(timer);
        resolve();
      });
      channel.postMessage({ workspace, requests, key });
    });
  } finally {
    pending.delete(key);
  }
}
