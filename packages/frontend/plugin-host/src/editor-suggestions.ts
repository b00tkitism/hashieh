import { signal } from '@preact/signals-core';
import type * as Y from 'yjs';
import { z } from 'zod';

import { type AccessContext, denied, openAccess } from './access-session';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import { checkNeighbours, inspectInline } from './inline-types';
import { abortable, bounded } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import { isWritable } from './targets';

const required = ['editor.suggest', 'notes.read', 'workspace.write'] as const;
const safe = (value: string) =>
  !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value);
const plain = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(v => !!v.trim() && safe(v));
const website = plain(2048).refine(value => {
  if (!/^https:\/\/[^/?#\\\s@]+(?:[/?#][^\s\\]*)?$/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.href === value || url.href === value + '/')
    );
  } catch {
    return false;
  }
});
const option = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: plain(128) }).strict(),
  z
    .object({ kind: z.literal('note'), docId: z.string().refine(validId) })
    .strict(),
  z.object({ kind: z.literal('url'), url: website }).strict(),
]);
const results = z.array(option).max(6);
type Choice = z.infer<typeof option>;
type Surface = 'inline' | 'insert-link';
type Provide = (
  query: string,
  request: { surface: Surface; signal: AbortSignal }
) => unknown;
const registration = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    label: plain(60),
    picker: z.enum(['mention', 'link']),
    provide: z.custom<Provide>(fn => typeof fn === 'function'),
  })
  .strict();
type Source = {
  context: AccessContext;
  group: z.infer<typeof registration>;
  signal: AbortSignal;
};

export type SuggestionTarget = {
  docId: string;
  workspace: string;
  live(): boolean;
  surface: Surface;
  replacement?: { text: Y.Text; offset: number; length: number };
};

function fits({ replacement }: SuggestionTarget, choice: Choice) {
  if (!replacement) return true;
  const { text, offset, length } = replacement;
  if (choice.kind !== 'note')
    return (
      text.length -
        length +
        (choice.kind === 'url' ? choice.url : choice.text).length <=
      65536
    );
  try {
    // Remove the trigger from the coordinates first. Its right neighbour
    // becomes the character at the insertion point.
    const objects = inspectInline(text);
    if (objects.length >= 256) return false;
    for (const item of objects)
      if (item.offset >= offset + length) item.offset -= length;
    checkNeighbours(objects, offset, false, {
      kind: 'reference',
      pageId: choice.docId,
    });
    return true;
  } catch {
    return false;
  }
}
type Item = {
  key: string;
  kind: Choice['kind'];
  name: string;
  choose(apply: (choice: Choice) => void): Promise<boolean>;
};

function openGroup(
  source: Source,
  target: SuggestionTarget,
  query: string,
  menu: AbortSignal
) {
  const { context, group } = source;
  const { host, entry } = context;
  const { binding } = host;
  const { docId, surface } = target;
  const items = signal<Item[]>([]);
  const controller = new AbortController();
  const close = () => controller.abort();
  const session = openAccess(
    context,
    { id: target.workspace },
    required,
    AbortSignal.any([controller.signal, source.signal, menu]),
    true
  );
  const { workspace, signal: active } = session;
  const watched = new Map<string, () => void>();
  const titles = new Map<string, string>();
  const title = (id: string) => {
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    return meta &&
      !meta.trash &&
      binding.hasDocument(id) &&
      !isDenied(binding, workspace, id)
      ? (meta.title ?? '')
      : undefined;
  };
  const current = () => {
    session.validate();
    if (
      !isEnabled(entry.status) ||
      host.entries.get(entry.manifest.id) !== entry ||
      !target.live() ||
      binding.activeDocId !== docId ||
      title(docId) === undefined ||
      !isWritable(binding, workspace, docId)
    )
      throw denied();
    for (const [id, before] of titles) if (title(id) !== before) throw denied();
  };
  const verify = () => {
    try {
      current();
    } catch {
      close();
    }
  };
  const watch = (id: string) => {
    if (!watched.has(id))
      watched.set(id, binding.access?.watch(id) ?? (() => {}));
  };
  const cleanup = [
    binding.accessChanged.subscribe(verify),
    binding.selected.subscribe(verify),
    binding.changes.subscribe(change => {
      if (watched.has(change.docId)) verify();
    }),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    active.removeEventListener('abort', dispose);
    clearTimeout(timer);
    while (cleanup.length) cleanup.pop()?.();
    for (const off of watched.values()) off();
    watched.clear();
    session.dispose();
    items.value = [];
  };
  active.addEventListener('abort', dispose, { once: true });
  async function authorize(ids: string[]) {
    current();
    await requireWorkspace(session);
    const allowed = await readableSubset(session, [docId, ...ids]);
    if (!allowed.has(docId)) throw denied();
    const write = async () =>
      binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
    const ok = session.core.local
      ? await bounded(() => abortable(active, write()))
      : await session.request(write);
    current();
    if (ok !== true) throw denied();
    return allowed;
  }
  let choosing = false;
  async function choose(choice: Choice, apply: (choice: Choice) => void) {
    if (choosing || active.aborted) return false;
    choosing = true;
    try {
      const allowed = await authorize(
        choice.kind === 'note' ? [choice.docId] : []
      );
      current();
      if (choice.kind === 'note' && !allowed.has(choice.docId)) throw denied();
      if (!fits(target, choice)) throw denied();
      apply(choice);
      return true;
    } catch {
      return false;
    } finally {
      close();
    }
  }
  async function request() {
    watch(docId);
    await authorize([]);
    current();
    // Only the query goes to the extension. Never send surrounding text,
    // a selection, the built-in results or the editor handle.
    const raw = await bounded(
      () =>
        abortable(
          active,
          Promise.resolve(group.provide(query, { surface, signal: active }))
        ),
      2000
    );
    current();
    if (!Array.isArray(raw) || !raw.length || raw.length > 6) return close();
    const rows = parse(results, raw);
    const allowed = await authorize(
      rows.flatMap(r => (r.kind === 'note' ? [r.docId] : []))
    );
    const list: Item[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const key = JSON.stringify(row);
      if (seen.has(key)) continue;
      seen.add(key);
      // Insert Link can turn an external URL into a live website embed.
      // Only offer existing notes there. Inline URLs render as literal links.
      if (surface === 'insert-link' && row.kind !== 'note') continue;
      if (group.picker === 'link' && row.kind === 'text') continue;
      let name: string;
      if (row.kind === 'note') {
        if (!allowed.has(row.docId) || row.docId === docId) continue;
        const label = title(row.docId);
        if (label === undefined || !safe(label)) continue;
        watch(row.docId);
        titles.set(row.docId, label);
        name = label ? label.slice(0, 200) + ' · ' + row.docId : row.docId;
      } else name = row.kind === 'text' ? row.text : row.url;
      if (!fits(target, row)) continue;
      list.push({
        key: 'ext-' + crypto.randomUUID(),
        kind: row.kind,
        name,
        choose: fn => choose(row, fn),
      });
    }
    current();
    if (!list.length) return close();
    // Expire even an untouched menu. Revocation and dismissal clear it sooner.
    timer = setTimeout(close, 30000);
    items.value = list;
  }
  if (!session.core.local) {
    globalThis.addEventListener?.('offline', close);
    cleanup.push(() => globalThis.removeEventListener?.('offline', close));
  }
  timer = setTimeout(() => {
    request().catch(close);
  }, 120);
  return {
    key: 'ext-' + crypto.randomUUID(),
    name: entry.manifest.id + ' · ' + group.label,
    items,
  };
}

export class EditorSuggestions {
  private readonly sources = new Map<string, Source>();
  get any() {
    return this.sources.size > 0;
  }
  register(context: AccessContext, raw: unknown) {
    required.forEach(context.check);
    const { entry } = context;
    const group = parse(registration, raw);
    const key = JSON.stringify([entry.manifest.id, group.id]);
    if (this.sources.has(key))
      throw new PluginError('conflict', 'Duplicate editor suggestion group');
    if (
      [...this.sources.values()].filter(s => s.context.entry === entry)
        .length >= 4
    )
      throw new PluginError(
        'limit',
        'Up to four suggestion groups per extension'
      );
    const stop = new AbortController();
    const { provide } = group;
    group.provide = entry.lifetime.timed(
      'editor:suggestions',
      (query, request) => provide(query, request)
    );
    this.sources.set(key, { context, group, signal: stop.signal });
    return entry.lifetime.add(() => {
      this.sources.delete(key);
      stop.abort();
    }, 'editor-suggestions');
  }
  open(target: SuggestionTarget, query: string, menu: AbortSignal) {
    if (
      menu.aborted ||
      query.length > 128 ||
      !safe(query) ||
      !this.sources.size ||
      !target.live()
    )
      return [];
    const groups: ReturnType<typeof openGroup>[] = [];
    for (const source of this.sources.values()) {
      if (target.surface === 'insert-link' && source.group.picker !== 'link')
        continue;
      try {
        groups.push(openGroup(source, target, query, menu));
      } catch {
        // A missing grant or interrupted registration cannot break native items.
      }
    }
    return groups;
  }
}
