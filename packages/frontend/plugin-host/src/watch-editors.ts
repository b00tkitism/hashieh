import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  openAccess,
} from './access-session';
import { readableSubset } from './doc-visibility';
import type { EditorInstance } from './editor-instances';
import { parse, PluginError } from './errors';
import type { Disposable } from './lifetime';
import { requireWorkspace } from './metadata-session';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.infer<typeof options>;
type Change = {
  type:
    | 'created'
    | 'ready'
    | 'mode'
    | 'focus'
    | 'blur'
    | 'activation'
    | 'layout'
    | 'readonly'
    | 'disposed';
  instanceId: string;
};
type Update =
  | { status: 'ready'; editors: EditorInstance[]; changes: Change[] }
  | {
      status: 'unavailable';
      code:
        | 'offline'
        | 'timeout'
        | 'permission_denied'
        | 'limit'
        | 'unavailable';
    };

const permissions = ['notes.read', 'editor.observe'] as const;

async function read({ host }: AccessContext, session: AccessSession) {
  const { workspace } = session;
  await requireWorkspace(session);
  const candidates = host.instances.candidates(workspace);
  const ids = new Map(candidates.map(row => [row.instanceId, row.docId]));
  const allowed = await readableSubset(session, Array.from(ids.values()));
  session.validate();
  const rows = host.instances
    .candidates(workspace)
    .filter(
      row => ids.get(row.instanceId) === row.docId && allowed.has(row.docId)
    );
  if (rows.length > 128)
    throw new PluginError('limit', 'Too many visible editors');
  return structuredClone(rows);
}

function differences(before: EditorInstance[], after: EditorInstance[]) {
  const changes: Change[] = [];
  const old = new Map(before.map(row => [row.instanceId, row]));
  const next = new Set(after.map(row => row.instanceId));
  for (const { instanceId } of before) {
    // Drop the note ID as soon as visibility ends. A disposal can also mean
    // the note was removed, trashed, or is no longer readable by this user.
    if (!next.has(instanceId)) changes.push({ type: 'disposed', instanceId });
  }
  for (const row of after) {
    const { instanceId } = row;
    const previous = old.get(instanceId);
    if (!previous) changes.push({ type: 'created', instanceId });
    if (row.ready && !previous?.ready)
      changes.push({ type: 'ready', instanceId });
    if (row.focused !== !!previous?.focused)
      changes.push({ type: row.focused ? 'focus' : 'blur', instanceId });
    if (row.active !== !!previous?.active)
      changes.push({ type: 'activation', instanceId });
    if (
      previous &&
      (previous.split !== row.split ||
        previous.paneId !== row.paneId ||
        previous.role !== row.role)
    )
      changes.push({ type: 'layout', instanceId });
    if (previous && previous.readonly !== row.readonly)
      changes.push({ type: 'readonly', instanceId });
    // A native mode switch can replace the editor host inside the same pane.
    const prior =
      previous ??
      before.find(
        item =>
          item.paneId === row.paneId &&
          item.docId === row.docId &&
          !next.has(item.instanceId)
      );
    if (prior && prior.mode !== row.mode)
      changes.push({ type: 'mode', instanceId });
  }
  return changes;
}

export function instancesAPI(context: AccessContext) {
  const { host, entry } = context;
  const { binding } = host;
  const { lifetime } = entry;
  let observers = 0;
  return {
    async instances(ws: WorkspaceInfo, opts: Options = {}) {
      const session = openAccess(
        context,
        ws,
        permissions,
        parse(options, opts).signal,
        true
      );
      let invalidated = false;
      const stop = binding.accessChanged.subscribe(() => {
        invalidated = true;
      });
      const stopNotes = binding.changes.subscribe(change => {
        if (change.kind === 'access') invalidated = true;
      });
      try {
        // A revocation notification can beat the server's earlier reply.
        // Never reinterpret an old catalog answer as a new decision.
        for (let attempt = 0; attempt < 3; attempt++) {
          invalidated = false;
          const rows = await read(context, session);
          session.validate();
          if (!invalidated) return rows;
        }
        throw new PluginError('unavailable', 'Editor access is changing');
      } finally {
        stop();
        stopNotes();
        session.dispose();
      }
    },
    watchInstances(
      ws: WorkspaceInfo,
      listener: (update: Update) => void,
      opts: Options = {}
    ): Disposable {
      if (typeof listener !== 'function')
        throw new PluginError('invalid', 'Expected an editor listener');
      if (observers >= 8)
        throw new PluginError('limit', 'Too many editor listeners');
      const session = openAccess(
        context,
        ws,
        permissions,
        parse(options, opts).signal,
        true
      );
      const { signal } = session;
      const name = 'editor:instances';
      const deliver = lifetime.timed(name, listener);
      let before: EditorInstance[] = [];
      let previous: Update['status'] | undefined;
      let failure: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let running = false;
      let dirty = false;
      let stopped = false;
      const off: Array<() => void> = [];
      const sub = lifetime.add(() => {
        stopped = true;
        observers--;
        clearTimeout(timer);
        signal.removeEventListener('abort', sub.dispose);
        for (const clear of off) clear();
        before = [];
        session.dispose();
      }, name);
      observers++;
      signal.addEventListener('abort', sub.dispose, { once: true });
      const publish = (update: Update) => {
        if (stopped || signal.aborted) return;
        try {
          deliver(structuredClone(update));
        } catch {
          /* The lifetime reports listener failures. */
        }
      };
      // Ignore ordinary repaints and keystrokes. Access events, editor
      // mounts and window focus always trigger a fresh authorization check.
      let checkPending = false;
      let rendered = '';
      function onDraw() {
        if (stopped) return;
        try {
          const now = JSON.stringify(
            host.instances.candidates(session.workspace)
          );
          if (now === rendered) return;
          rendered = now;
        } catch {
          /* read() reports the limit without leaking any rows. */
        }
        schedule();
      }
      function schedule() {
        if (stopped) return;
        dirty = true;
        if (!running && !checkPending) {
          checkPending = true;
          clearTimeout(timer);
          timer = setTimeout(run, 20);
        }
      }
      function run() {
        if (stopped) return;
        checkPending = false;
        running = true;
        dirty = false;
        // Keep the baseline current even if access or activation scheduled
        // this check before the render carrying the next read-only state.
        try {
          rendered = JSON.stringify(
            host.instances.candidates(session.workspace)
          );
        } catch {
          rendered = '';
        }
        void read(context, session)
          .then(editors => {
            if (stopped || signal.aborted || dirty) return;
            session.validate();
            const changes = differences(before, editors);
            const initial = previous !== 'ready';
            previous = 'ready';
            before = editors;
            failure = undefined;
            if (initial || changes.length)
              publish({ status: 'ready', editors, changes });
          })
          .catch(error => {
            if (stopped || signal.aborted || dirty) return;
            before = [];
            previous = 'unavailable';
            const value =
              error instanceof PluginError ? error.code : 'unavailable';
            const code =
              value === 'offline' ||
              value === 'timeout' ||
              value === 'permission_denied' ||
              value === 'limit'
                ? value
                : 'unavailable';
            if (code !== failure) publish({ status: 'unavailable', code });
            failure = code;
            if (code === 'permission_denied') sub.dispose();
          })
          .finally(() => {
            running = false;
            if (stopped) return;
            if (dirty) schedule();
            else if (!session.core.local) timer = setTimeout(run, 15000);
          });
      }
      off.push(
        binding.activeChanged.subscribe(schedule),
        binding.viewChanged.subscribe(onDraw),
        binding.accessChanged.subscribe(schedule),
        host.instances.changed.subscribe(schedule),
        binding.changes.subscribe(change => {
          if (change.kind !== 'content' && change.kind !== 'metadata')
            schedule();
        })
      );
      for (const type of ['offline', 'online']) {
        globalThis.addEventListener?.(type, schedule);
        off.push(() => globalThis.removeEventListener?.(type, schedule));
      }
      schedule();
      return sub;
    },
  };
}
