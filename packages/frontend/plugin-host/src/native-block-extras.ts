import { z } from 'zod';

import { type AccessContext, denied, openAccess } from './access-session';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import type { Manifest } from './manifest';
import { requireWorkspace } from './metadata-session';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import { isTargetValid, type Target } from './targets';
import type { WorkspaceInfo } from './workspace';

const plain = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      v =>
        !!v.trim() &&
        !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(v)
    );
const label = plain(200);
const block = z
  .object({
    blockId: z.string().refine(validId),
    badge: plain(60).optional(),
    before: plain(256).optional(),
    after: plain(256).optional(),
    actions: z
      .array(
        z
          .string()
          .max(160)
          .regex(/^[\w.-]+$/)
      )
      .min(1)
      .max(3)
      .refine(ids => new Set(ids).size === ids.length)
      .optional(),
  })
  .strict()
  .refine(v => !!(v.badge || v.before || v.after || v.actions));

type Command = Manifest['contributes']['commands'][number];
export type BlockExtra = z.infer<typeof block>;
export type ExtraGroup = {
  source: string;
  docId: string;
  blocks: BlockExtra[];
  signal: AbortSignal;
  visible(): boolean;
  button(
    id: string,
    at: Target
  ): { title: string; active?: boolean } | undefined;
  run(
    id: string,
    at: Target,
    live: () => boolean,
    title: string
  ): Promise<boolean>;
};

/** Declarative content only. A plugin never receives the block's view or DOM. */
export class BlockExtras {
  readonly groups = new Set<ExtraGroup>();
  private readonly reserved = new Map<string, Set<string>>();

  constructor(private readonly redraw: () => void) {}

  async register(
    context: AccessContext,
    ws: WorkspaceInfo,
    docId: string,
    raw: unknown
  ) {
    const { host, entry, check } = context;
    const { binding, actions } = host;
    const { id: source } = entry.manifest;
    check('notes.read');
    checkId(ws, docId);
    if (!Array.isArray(raw) || !raw.length || raw.length > 128)
      throw new PluginError('invalid', 'Expected 1 to 128 blocks');
    const blocks = parse(z.array(block), raw);
    const byId = new Map(blocks.map(row => [row.blockId, row]));
    if (byId.size !== blocks.length)
      throw new PluginError('conflict', 'Duplicate block');
    const commands = new Map<string, { command: Command; token: symbol }>();
    let writer = false;
    for (const row of blocks) {
      for (const id of row.actions ?? []) {
        const command = actions.get(id);
        const editor = command?.editor;
        const token = host.commandRegistration(id);
        if (
          !command ||
          !token ||
          !editor ||
          !host.ownsCommand(entry, id) ||
          (editor.selection && editor.selection !== 'block') ||
          !label.safeParse(editor.title ?? command.title).success
        )
          throw new PluginError('invalid', 'Expected an owned block command');
        if (editor.write) writer = true;
        commands.set(id, { command, token });
      }
    }

    // Reserve pending registrations too. Two overlapping reads of the same
    // note must not put duplicate buttons on screen.
    const notes = this.reserved.get(source) ?? new Set<string>();
    if (notes.has(docId))
      throw new PluginError('conflict', 'Note already registered');
    if (notes.size >= 8)
      throw new PluginError('limit', 'Up to eight open note registrations');
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      writer ? ['notes.read', 'workspace.write'] : ['notes.read'],
      end.signal,
      true
    );
    const { workspace, signal, core } = session;
    const bound = binding.bindDocument(ws, docId, entry.lifetime);
    const { redraw, groups } = this;
    let generation = 0;
    let ready = false;
    let writable = false;
    const stops: (() => void)[] = [];
    // A subscription can close synchronously while it is being installed.
    const track = (stop: () => void) => {
      if (signal.aborted) stop();
      else stops.push(stop);
    };
    function current() {
      session.validate();
      if (
        !isEnabled(entry.status) ||
        host.entries.get(source) !== entry ||
        !bound?.isOpen() ||
        !binding.hasDocument(docId) ||
        workspace.docCollection.meta?.getDocMeta(docId)?.trash ||
        isDenied(binding, workspace, docId)
      )
        throw denied();
    }
    function visible() {
      if (!ready || binding.activeDocId !== docId) return false;
      try {
        current();
        return true;
      } catch {
        return false;
      }
    }
    async function authorize(write: boolean) {
      current();
      await requireWorkspace(session);
      if (!(await readableSubset(session, [docId])).has(docId)) throw denied();
      const request = async () =>
        binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
      const allowed =
        write &&
        (core.local
          ? await bounded(() => abortable(signal, request()))
          : await session.request(request)) === true;
      current();
      return allowed;
    }
    function valid(id: string, at: Target) {
      const saved = commands.get(id);
      return (
        visible() &&
        at.workspace === workspace.id &&
        at.doc === docId &&
        at.kind === 'block' &&
        at.offset === -1 &&
        at.length === 0 &&
        !at.selected &&
        at.flavour.startsWith('affine:') &&
        byId.get(at.id)?.actions?.includes(id) &&
        saved &&
        actions.get(id) === saved.command &&
        host.commandRegistration(id) === saved.token &&
        host.ownsCommand(entry, id) &&
        (!saved.command.editor?.write || (writable && at.writable)) &&
        isTargetValid(binding, at)
      );
    }
    function resolve(id: string, at: Target) {
      if (!valid(id, at)) return;
      const result = actions.resolve(id, [at], 'block');
      const item = result?.item;
      // Child choices need their menu. Only a direct command belongs here.
      if (
        !result ||
        !item ||
        item.items?.length ||
        item.disabled ||
        !label.safeParse(item.title).success ||
        !valid(id, at)
      )
        return;
      return { title: item.title, active: item.active, args: result.args };
    }
    const group: ExtraGroup = {
      source,
      docId,
      blocks,
      signal,
      visible,
      button(id, at) {
        const item = resolve(id, at);
        return item && { title: item.title, active: item.active };
      },
      async run(id, at, live, title) {
        if (!live() || !valid(id, at)) return false;
        const started = generation;
        const write = !!commands.get(id)?.command.editor?.write;
        await host.activate(source);
        if (!live() || !valid(id, at)) return false;
        let allowed: boolean;
        try {
          allowed = await authorize(write);
        } catch {
          close();
          return false;
        }
        if (generation !== started || !live()) return false;
        if (write && !allowed) {
          writable = false;
          redraw();
          return false;
        }
        const item = resolve(id, at);
        // A presenter can itself dispose the command, change panes or edit.
        // No await or owner lookup between this guard and the actual handler.
        if (
          !item ||
          item.title !== title ||
          generation !== started ||
          !live() ||
          !valid(id, at)
        ) {
          redraw();
          return false;
        }
        const running = host.runHandler(entry, id, item.args);
        void host.fire('onCommand:' + id).catch(console.error);
        await running;
        actions.presented.emit();
        return true;
      },
    };
    notes.add(docId);
    this.reserved.set(source, notes);
    const sub = entry.lifetime.add(() => {
      ready = false;
      generation++;
      signal.removeEventListener('abort', sub.dispose);
      end.abort();
      session.dispose();
      while (stops.length) stops.pop()?.();
      notes.delete(docId);
      if (!notes.size) this.reserved.delete(source);
      if (groups.delete(group)) redraw();
    }, 'native-block-extras');
    const close = sub.dispose;
    signal.addEventListener('abort', close, { once: true });
    const checkNow = () => {
      try {
        current();
        redraw();
      } catch {
        close();
      }
    };
    // Hide while an access change is being checked. Coalesce successive
    // invalidations and never publish an answer for an earlier generation.
    let pending: Promise<void> | undefined;
    const refresh = () => {
      generation++;
      if (ready) {
        ready = false;
        redraw();
      }
      pending ??= (async () => {
        for (;;) {
          const started = generation;
          const allowed = await authorize(writer);
          if (started === generation) {
            writable = allowed;
            ready = true;
            pending = undefined;
            redraw();
            return;
          }
        }
      })();
      return pending;
    };
    const recheck = () => {
      refresh().catch(close);
    };
    try {
      current();
      track(binding.access?.watch(docId) ?? (() => {}));
      track(binding.accessChanged.subscribe(checkNow));
      track(
        binding.changes.subscribe(change => {
          if (change.docId === docId) checkNow();
        })
      );
      if (!core.local) {
        globalThis.addEventListener?.('offline', close);
        track(() => globalThis.removeEventListener?.('offline', close));
        track(core.access.watchDocumentAccess(docId, recheck, close, close));
        track(
          binding.activeChanged.subscribe(() => {
            if (binding.activeDocId === docId) recheck();
          })
        );
      }
      await refresh();
      current();
      groups.add(group);
      redraw();
      return sub;
    } catch (error) {
      close();
      throw error;
    }
  }
}
