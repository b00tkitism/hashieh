import { z } from 'zod';

import { type AccessContext, denied, openAccess } from './access-session';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { abortable, bounded, Signal } from './lifetime';
import type { Platform } from './manifest';
import {
  available,
  checkedRows,
  editable,
  validateSource,
} from './page-actions-access';
import { isSameSelection, isTargetValid, type Target } from './targets';
import type { WorkspaceInfo } from './workspace';

const surface = z.enum(['navigation', 'quick-create', 'share', 'selection']);
export type MobileSurface = z.infer<typeof surface>;
type Place = Pick<Target, 'id' | 'kind' | 'offset' | 'length' | 'revision'>;
type MobileTarget = { workspaceId: string } & (
  | { surface: 'navigation' | 'quick-create' }
  | { surface: 'share'; docId: string }
  | { surface: 'selection'; docId: string; places: readonly Place[] }
);
type Run = (target: MobileTarget, signal: AbortSignal) => void | Promise<void>;

const action = z
  .object({
    id: z.string().regex(/^[A-Za-z][\w.-]{0,63}$/),
    title: z
      .string()
      .max(100)
      .regex(/^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]*$/u)
      .refine(label => !!label.trim()),
    surface,
    write: z.boolean().optional(),
    run: z.custom<Run>(fn => typeof fn === 'function'),
  })
  .strict();
type Action = z.infer<typeof action>;
type Source = {
  workspaceId: string;
  key: string;
  context: AccessContext;
  action: Action;
  signal: AbortSignal;
  running: boolean;
};

class Registry {
  readonly sources = new Map<string, Source>();
  readonly changed = new Signal<void>();
  private revision = 0;
  snapshot = () => this.revision;
  refresh = () => {
    this.revision++;
    this.changed.emit();
  };
}
const registries = new WeakMap<Host, Registry>();
export function mobileRegistry(host: Host) {
  let found = registries.get(host);
  if (!found) {
    found = new Registry();
    registries.set(host, found);
  }
  return found;
}
const grant = (name: MobileSurface) =>
  name === 'navigation'
    ? 'workbench.navigate'
    : name === 'quick-create'
      ? 'workspace.write'
      : 'notes.read';
const stale = () => new PluginError('stale', 'Mobile target changed');

export function mobileActionsAPI(context: AccessContext, platform: Platform) {
  const { host, entry } = context;
  return {
    registerAction(ws: WorkspaceInfo, input: Action) {
      if (!['mobile', 'android', 'ios'].includes(platform))
        throw new PluginError(
          'unavailable',
          'Mobile actions require the mobile app or mobile web'
        );
      const offered = parse<Action>(action, input);
      if (offered.write !== undefined && offered.surface !== 'selection')
        throw new PluginError(
          'invalid',
          'Only selection actions take a write flag'
        );
      const { lifetime, manifest } = entry;
      lifetime.assertActive();
      const key = manifest.id + ':' + offered.id;
      const { sources, refresh } = mobileRegistry(host);
      if (sources.has(key))
        throw new PluginError('invalid', 'Duplicate mobile action');
      const at = [...sources.values()].filter(
        item => item.action.surface === offered.surface
      );
      if (
        at.length >= 12 ||
        at.filter(item => item.context.entry === entry).length >= 4
      )
        throw new PluginError('limit', 'Too many mobile actions');
      const end = new AbortController();
      const needs: Parameters<typeof openAccess>[2][number][] = [
        grant(offered.surface),
      ];
      if (offered.surface === 'selection') needs.push('editor.observe');
      if (offered.write) needs.push('workspace.write');
      const session = openAccess(context, ws, needs, end.signal, true);
      const source: Source = {
        context,
        key,
        workspaceId: session.workspace.id,
        signal: session.signal,
        action: {
          ...offered,
          run: lifetime.timed('mobile-action:' + offered.id, offered.run),
        },
        running: false,
      };
      sources.set(key, source);
      const sub = lifetime.add(() => {
        session.signal.removeEventListener('abort', sub.dispose);
        sources.delete(key);
        end.abort();
        session.dispose();
        refresh();
      }, 'mobile-action');
      session.signal.addEventListener('abort', sub.dispose, { once: true });
      if (session.signal.aborted) sub.dispose();
      else refresh();
      return sub;
    },
  };
}

function readSelection(host: Host, workspaceId: string, docId: string) {
  let targets: Target[];
  try {
    targets = host.actions.read();
    if (targets.length && host.actions.hasMore(targets)) return;
  } catch {
    return;
  }
  if (
    !targets.length ||
    targets.length > 32 ||
    targets.every(target => target.kind === 'text' && target.length === 0) ||
    targets.some(
      at =>
        at.workspace !== workspaceId ||
        at.doc !== docId ||
        !isTargetValid(host.binding, at)
    )
  )
    return;
  return targets;
}

function position({ id, kind, offset, length, revision }: Target): Place {
  return { id, kind, offset, length, revision };
}

/** Generate host-owned menu entries. Only the command selected by the user
 * receives the detached location after the live checks. */
export function mobileActions(
  host: Host,
  name: MobileSurface,
  workspaceId: string,
  docId?: string
) {
  const { binding } = host;
  const { sources, refresh } = mobileRegistry(host);
  const items = [...sources.values()].filter(
    item =>
      item.workspaceId === workspaceId &&
      item.action.surface === name &&
      !item.signal.aborted
  );
  if (!items.length || workspaceId !== binding.workspace?.id) return [];
  const page = name === 'selection' || name === 'share';
  if (page && (!docId || docId !== binding.activeDocId)) return [];
  const selected =
    name === 'selection' && docId
      ? readSelection(host, workspaceId, docId)
      : undefined;
  if (name === 'selection' && !selected) return [];
  const start = binding.activeDocId;
  return items.flatMap(source => {
    const { action, context, key } = source;
    const check = (initial: boolean) => {
      if (
        source.signal.aborted ||
        sources.get(key) !== source ||
        binding.activeDocId !== start
      )
        return false;
      try {
        validateSource(context, workspaceId, grant(name));
        if (page && (!docId || !available(context, docId))) return false;
        if (!initial && selected && docId) {
          const current = readSelection(host, workspaceId, docId);
          if (
            !current ||
            !isSameSelection(current, selected) ||
            !current.every((at, i) => at.writable === selected[i].writable)
          )
            return false;
        }
        return true;
      } catch {
        return false;
      }
    };
    if (!check(true)) return [];
    const valid = () => check(false);
    const canEdit = () =>
      !!docId &&
      editable(context, docId) &&
      selected?.every(at => at.writable) === true;
    const disabled = source.running || !!(action.write && !canEdit());
    const target = (): MobileTarget => {
      if (!valid()) throw stale();
      if (action.write && !canEdit()) throw denied();
      if (name === 'selection' && selected && docId)
        return {
          surface: name,
          workspaceId,
          docId,
          places: selected.map(position),
        };
      if (name === 'share' && docId)
        return { surface: name, workspaceId, docId };
      if (name === 'navigation' || name === 'quick-create')
        return { surface: name, workspaceId };
      throw stale();
    };
    return [
      {
        key,
        title: action.title,
        owner: context.entry.manifest.name,
        disabled,
        valid,
        async run() {
          if (source.running)
            throw new PluginError('busy', 'Mobile action running');
          if (disabled) throw denied();
          target();
          const controller = new AbortController();
          const signal = AbortSignal.any([controller.signal, source.signal]);
          const cancel = () => controller.abort(denied());
          const moved = () => controller.abort(stale());
          const stopPage = binding.activeChanged.subscribe(moved);
          const stopSelection =
            selected &&
            host.actions.selectionChanged.subscribe(() => {
              if (!valid()) moved();
            });
          source.running = true;
          refresh();
          let execution: Promise<void> | undefined;
          try {
            const intent =
              name === 'selection'
                ? action.write
                  ? 'write'
                  : 'read'
                : name === 'share'
                  ? 'read'
                  : name;
            await checkedRows(
              context,
              workspaceId,
              page && docId ? [docId] : [],
              signal,
              cancel,
              intent,
              () => {
                signal.throwIfAborted();
                const location = target();
                // The chosen action itself may open another note or edit the
                // selection. Continue to follow grants, account and workspace.
                stopPage();
                stopSelection?.();
                execution = bounded(() =>
                  abortable(
                    signal,
                    Promise.resolve(action.run(location, signal))
                  )
                );
              }
            );
            await execution;
          } finally {
            stopPage();
            stopSelection?.();
            source.running = false;
            controller.abort();
            refresh();
          }
        },
      },
    ];
  });
}
