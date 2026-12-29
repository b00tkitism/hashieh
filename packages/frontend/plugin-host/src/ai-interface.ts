import { z } from 'zod';

import type { PluginAIComposer } from '../types/ai';
import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import { AIError } from './ai-error';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { abortable, Signal } from './lifetime';
import { available, checkedRows, editable } from './page-actions-access';
import { isEnabled } from './plugin';
import type { WorkspaceInfo } from './workspace';

const title = z
  .string()
  .max(100)
  .regex(/^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]*$/u)
  .refine(label => !!label.trim());
const identity = { id: z.string().regex(/^[A-Za-z][\w.-]{0,63}$/), title };
type Part = { kind: 'paragraph' | 'heading' | 'quote' | 'code'; text: string };
type Artifact = { title: string; parts: readonly Part[] };
type Provider<T> = (signal: AbortSignal) => T | Promise<T>;
const callback = <T>() =>
  z.custom<Provider<T>>(value => typeof value === 'function');
const contextSource = z
  .object({ ...identity, provide: callback<string>() })
  .strict();
const action = z.object({ ...identity, prepare: callback<string>() }).strict();
const artifact = z
  .object({ ...identity, preview: callback<Artifact>() })
  .strict();

const content = (maximum: number) =>
  z
    .string()
    .max(maximum)
    .refine(
      text =>
        text.length <= maximum &&
        !!text.trim() &&
        !/[\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
          text.replace(/[\n\t\r]/gu, '')
        )
    );
const part = z
  .object({
    kind: z.enum(['paragraph', 'heading', 'quote', 'code']),
    text: content(16384),
  })
  .strict();
const artifactValue = z
  .object({ title, parts: z.array(part).min(1).max(64) })
  .strict();

type Kind = 'context' | 'action' | 'artifact';
type Value =
  | { kind: 'context' | 'action'; text: string }
  | { kind: 'artifact'; artifact: Artifact; insert: boolean };
export type AIInterfacePreview = Value;
export type AIInterfaceItem = {
  key: string;
  kind: Kind;
  title: string;
  name: string;
  plugin: string;
};
type Source = {
  entry: AIInterfaceItem;
  context: AccessContext;
  data: DataContext;
  session: AccessSession;
  provider: Provider<string | Artifact>;
};
class Registry {
  items = new Map<string, Source>();
  changed = new Signal<void>();
  active = false;
}
const registries = new WeakMap<Host, Registry>();
export function aiInterfaceRegistry(host: Host) {
  let instance = registries.get(host);
  if (!instance) {
    instance = new Registry();
    registries.set(host, instance);
  }
  return instance;
}

function allowed(source: Source) {
  const {
    context: { host, entry },
    session,
  } = source;
  session.validate();
  if (
    host.isShared ||
    host.binding.workspace !== session.workspace ||
    host.entries.get(entry.manifest.id) !== entry ||
    !isEnabled(entry.status) ||
    host.ai.isRunning()
  )
    throw denied();
}

export function aiInterfaceAPI(context: AccessContext, data: DataContext) {
  const { entry, host } = context;
  const { lifetime, manifest } = entry;
  const registry = aiInterfaceRegistry(host);
  function register(
    ws: WorkspaceInfo,
    kind: Kind,
    info: { id: string; title: string },
    provider: Provider<string | Artifact>
  ) {
    context.check('ai.interface');
    const key = manifest.id + ':' + info.id;
    if (registry.items.has(key))
      throw new PluginError('invalid', 'Duplicate AI interface ID');
    if (
      registry.items.size >= 128 ||
      [...registry.items.values()].filter(item => item.context.entry === entry)
        .length >= 16
    )
      throw new PluginError('limit', 'Too many chat contributions');
    const stop = new AbortController();
    const session = openAccess(
      context,
      ws,
      ['ai.interface'],
      stop.signal,
      true
    );
    const item = {
      key,
      kind,
      name: manifest.name,
      plugin: manifest.id,
      title: info.title,
    };
    const source: Source = {
      context,
      data,
      entry: item,
      session,
      provider: lifetime.timed('ai-interface:' + info.id, provider),
    };
    registry.items.set(key, source);
    const sub = lifetime.add(() => {
      session.signal.removeEventListener('abort', sub.dispose);
      registry.items.delete(key);
      stop.abort();
      session.dispose();
      registry.changed.emit();
    }, 'ai-interface');
    session.signal.addEventListener('abort', sub.dispose, { once: true });
    if (session.signal.aborted) sub.dispose();
    else registry.changed.emit();
    return sub;
  }
  return {
    registerContextSource(
      ws: WorkspaceInfo,
      input: z.infer<typeof contextSource>
    ) {
      const value = parse(contextSource, input);
      return register(ws, 'context', value, value.provide);
    },
    registerAction(ws: WorkspaceInfo, input: z.infer<typeof action>) {
      const value = parse(action, input);
      return register(ws, 'action', value, value.prepare);
    },
    registerArtifact(ws: WorkspaceInfo, input: z.infer<typeof artifact>) {
      const value = parse(artifact, input);
      return register(ws, 'artifact', value, value.preview);
    },
  };
}

export function aiInterfaceItems(host: Host, workspaceId: string) {
  const registry = registries.get(host);
  if (!registry || !workspaceId || host.binding.workspace?.id !== workspaceId)
    return [];
  const items: AIInterfaceItem[] = [];
  for (const source of registry.items.values()) {
    try {
      allowed(source);
      items.push(source.entry);
    } catch {
      /* withdrawal is synchronous */
    }
  }
  return items;
}

function output(source: Source, value: unknown, insert: boolean): Value {
  const { kind, title } = source.entry;
  if (kind === 'artifact') {
    if (
      typeof value !== 'object' ||
      !value ||
      !('parts' in value) ||
      !Array.isArray(value.parts) ||
      value.parts.length > 64
    )
      throw new AIError('invalid_output');
    const artifact = parse(artifactValue, value);
    if (
      artifact.parts.reduce(
        (n, part) => n + part.text.length,
        artifact.title.length
      ) > 32768
    )
      throw new AIError('limit_exceeded');
    return { kind, artifact, insert };
  }
  const maximum = kind === 'action' ? 8000 : 32768;
  const text = parse(content(maximum), value);
  const added = kind === 'context' ? title + '\n\n' + text : text;
  if (added.length > maximum) throw new AIError('limit_exceeded');
  return { kind, text: added };
}

function nativeBlocks(artifact: Artifact) {
  const blocks = artifact.parts.map(({ kind, text }) =>
    kind === 'code'
      ? { flavour: 'affine:code', text }
      : {
          flavour: 'affine:paragraph',
          props: {
            type:
              kind === 'heading' ? 'h3' : kind === 'quote' ? 'quote' : 'text',
          },
          text,
        }
  );
  return [
    {
      flavour: 'affine:paragraph',
      props: { type: 'h2' },
      text: artifact.title,
    },
    ...blocks,
  ];
}

export type AIInterfaceReview = {
  preview: (value: Value, signal: AbortSignal) => Promise<boolean>;
  handoff: () => void;
  alert: (message: ReturnType<typeof aiInterfaceFailure>) => void;
};
export function aiInterfaceFailure(
  error: unknown
): 'offline' | 'changed' | 'quota' | 'unavailable' {
  const code =
    error && typeof error === 'object' && 'code' in error ? error.code : '';
  if (code === 'offline' || code === 'quota') return code;
  if (
    code === 'stale_context' ||
    code === 'permission_denied' ||
    code === 'closed'
  )
    return 'changed';
  return 'unavailable';
}
const stale = () => new AIError('stale_context');

/** Selection comes from a trusted native click. Nothing about the composer,
 * its prompt, attached files, current note or selected model reaches a provider. */
export async function selectAIInterface(
  host: Host,
  target: PluginAIComposer,
  item: AIInterfaceItem,
  view: AIInterfaceReview,
  pending: AbortSignal
) {
  const registry = aiInterfaceRegistry(host);
  const source = registry.items.get(item.key);
  if (!source || source.entry !== item) throw stale();
  if (registry.active) throw new AIError('busy');
  const { context, data } = source;
  const { entry } = context;
  const { binding } = host;
  const { workspaceId, docId } = target;
  const end = new AbortController();
  const external = AbortSignal.any([
    source.session.signal,
    pending,
    target.signal,
    end.signal,
    AbortSignal.timeout(120000),
  ]);
  const session = openAccess(
    context,
    { id: workspaceId },
    ['ai.interface'],
    external,
    true
  );
  const { signal, workspace, core } = session;
  const detach: (() => void)[] = [];
  const cancel = () => end.abort(stale());
  const disconnected = () => end.abort(new AIError('offline'));
  registry.active = true;
  let released = false;
  try {
    const workbench = binding.workbench?.();
    const check = () => {
      session.validate();
      allowed(source);
      if (
        !target.isCurrent() ||
        registry.items.get(item.key) !== source ||
        (docId && (binding.activeDocId !== docId || !available(context, docId)))
      )
        throw stale();
      if (!core.local && globalThis.navigator?.onLine === false)
        throw new AIError('offline');
      workbench?.check();
    };
    check();
    if (workbench) detach.push(workbench.watch(cancel));
    detach.push(binding.activeChanged.subscribe(cancel));
    const refresh = async () => {
      check();
      if (core.local) return;
      const { access } = scoped(
        session,
        await session.request(core.access.workspace)
      );
      if (
        !['Owner', 'Admin', 'Collaborator', 'External'].includes(
          access?.role
        ) ||
        access.permissions?.Workspace_Read !== true ||
        access.permissions.Workspace_Sync !== true ||
        access.permissions.Workspace_Copilot !== true
      )
        throw denied();
      if (docId && !(await readableSubset(session, [docId])).has(docId))
        throw denied();
      check();
    };
    if (!core.local) {
      globalThis.addEventListener?.('offline', disconnected);
      detach.push(() =>
        globalThis.removeEventListener?.('offline', disconnected)
      );
      await session.request(
        async () =>
          new Promise<void>(ready =>
            detach.push(
              core.access.watchAccess(
                'workspace.members.changed',
                cancel,
                cancel,
                { ready, offline: disconnected, quotaChanged: () => {} }
              )
            )
          )
      );
    }
    await refresh();
    if (docId) {
      detach.push(
        binding.accessChanged.subscribe(() => {
          if (!available(context, docId)) cancel();
        })
      );
      detach.push(
        binding.changes.subscribe(change => {
          if (
            change.docId === docId &&
            [
              'access',
              'deleted',
              'trashed',
              'replaced',
              'created',
              'restored',
            ].includes(change.kind)
          )
            cancel();
        })
      );
      if (!core.local) {
        await session.request(
          async () =>
            new Promise<void>(ready =>
              detach.push(
                core.access.watchDocumentAccess(
                  docId,
                  cancel,
                  disconnected,
                  disconnected,
                  false,
                  ready
                )
              )
            )
        );
        await refresh();
      }
    }
    check();
    const provider = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const result = await abortable(
      provider,
      Promise.resolve(source.provider(provider))
    );
    check();
    const value = output(source, result, false);
    if (value.kind === 'artifact')
      value.insert = !!(
        docId &&
        host.proposals &&
        host.grants.has(entry, 'notes.read') &&
        editable(context, docId) &&
        binding.canWriteWorkspace &&
        (await abortable(
          signal,
          Promise.resolve(
            binding.permission?.(workspace, 'Doc_Update', docId, 'fresh')
          )
        )) === true
      );
    await refresh();
    check();
    if (!(await abortable(signal, view.preview(value, signal)))) return;
    await refresh();
    check();
    if (value.kind !== 'artifact') {
      if (!target.append(value.kind, value.text)) throw stale();
      return;
    }
    if (!value.insert || !docId || !host.proposals) throw denied();
    const current = await checkedRows(
      context,
      workspaceId,
      [docId],
      signal,
      cancel,
      'write',
      () => {}
    );
    await current();
    check();
    released = true;
    view.handoff();
    check();
    const outcome = await host.proposals.request(
      entry,
      data,
      {
        summary: value.artifact.title,
        documents: [
          {
            docId,
            operations: [
              { type: 'block.insert', blocks: nativeBlocks(value.artifact) },
            ],
          },
        ],
      },
      { signal }
    );
    if (outcome.status === 'stale') throw stale();
    if (outcome.status === 'failed') throw new AIError('tool_failed');
  } catch (error) {
    if (
      released &&
      !pending.aborted &&
      !target.signal.aborted &&
      !(error instanceof AIError && error.code === 'cancelled')
    )
      view.alert(aiInterfaceFailure(error));
    throw error;
  } finally {
    registry.active = false;
    end.abort();
    while (detach.length) detach.pop()?.();
    session.dispose();
  }
}
