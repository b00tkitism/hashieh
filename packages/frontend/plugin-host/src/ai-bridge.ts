import type { PluginAIBridge } from '../types/ai';
import { AIError } from './ai-error';
import { aiInterfaceItems, aiInterfaceRegistry } from './ai-interface';
import { describePlugins, pluginsTool, pluginsToolId } from './ai-plugins';
import type { Host } from './host';

/** Without plugins, nothing here depends on who asks. */
const nobody = 'no-plugins';

type Render = NonNullable<PluginAIBridge['renderMarkdown']>;

let host: Host | undefined;
let isSafeMode = false;
let render: Render | undefined;

/** In safe mode, chat can only learn which plugins there are. */
export function setPluginAIHost(
  runtime: Host | undefined,
  options: { isSafeMode?: boolean; renderMarkdown?: Render } = {}
) {
  host = runtime;
  isSafeMode = !!options.isSafeMode;
  render = options.renderMarkdown;
}

const running = () => (isSafeMode ? undefined : host);
const accountId = () => {
  const runtime = running();
  return runtime?.aiAccount ?? (runtime?.entries.size ? undefined : nobody);
};

const bridge: PluginAIBridge = {
  accountId,
  hasInterface(workspaceId) {
    const runtime = running();
    return !!runtime && aiInterfaceItems(runtime, workspaceId).length > 0;
  },
  async openInterface(target) {
    const runtime = running();
    if (!runtime || target.signal.aborted) return;
    const { showAIInterface } = await import('./ai-interface-view');
    if (running() === runtime) await showAIInterface(runtime, target);
  },
  list(identity) {
    if (identity.account !== accountId()) {
      return [];
    }
    let tools: unknown[] = [];
    try {
      tools = running()?.ai.list(identity) ?? [];
    } catch {
      // Another note is open than the one that the chat is beside.
    }
    return [...tools, pluginsTool()];
  },
  async invoke(identity, id, revision, args) {
    const runtime = running();
    if (id === pluginsToolId) {
      if (revision !== pluginsTool().revision) {
        throw new AIError('tool_unavailable');
      }
      if (
        identity.signal.aborted ||
        identity.account !== accountId() ||
        !identity.current('session')
      ) {
        throw new AIError('stale_context');
      }
      return describePlugins(host, args, isSafeMode);
    }
    if (!runtime) {
      throw new AIError('tool_unavailable');
    }
    return runtime.ai.invoke(identity, id, revision, args);
  },
  proposal(id) {
    const proposals = running()?.proposals;
    return (
      proposals?.state(id) ?? {
        id,
        status: proposals?.outcome(id) ?? 'unknown',
      }
    );
  },
  outcomes: sessionId => running()?.proposals?.ofSession(sessionId) ?? [],
  review: id => running()?.proposals?.review(id),
  endSession: sessionId => running()?.proposals?.endSession(sessionId),
  subscribe(listener) {
    const runtime = host;
    const off = [
      runtime?.ai.changes.subscribe(listener),
      runtime && aiInterfaceRegistry(runtime).changed.subscribe(listener),
      runtime?.updates.subscribe(listener),
      runtime?.proposals?.changes.subscribe(listener),
    ];
    return () => off.forEach(dispose => dispose?.());
  },
  renderMarkdown(element, markdown) {
    if (render && running()?.binding.workspace) {
      return render(element, markdown);
    }
    element.textContent = markdown;
    return { dispose: () => element.replaceChildren() };
  },
  openDoc(docId, blockId) {
    const binding = running()?.binding;
    if (binding?.workspace && binding.hasDocument(docId)) {
      binding.openDoc?.(docId, { blockId });
    }
  },
};

export function getPluginAI(): PluginAIBridge {
  return bridge;
}
