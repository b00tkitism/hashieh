import { z } from 'zod';

import type { AccessContext } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { platformFiles } from './files';
import { stableText } from './json';
import { awaitTables } from './lifetime';
import { requireWorkspace } from './metadata-session';
import type { Options } from './plugin';
import type { PluginPreferences } from './preferences';
import { openReviewScope } from './record-bulk-scope';
import { digest } from './resource';
import {
  collectFiles,
  compareFiles,
  restoreFiles,
  verifyFiles,
} from './storage-archives-files';
import {
  invalidStorage,
  packStorage,
  staleStorage,
  type StorageArchive,
  StorageBuffer,
  storageId,
  type StoredSection,
  unique,
  unpackStorage,
} from './storage-archives-format';
import { collectLocal, restoreLocal } from './storage-archives-local';
import {
  collectNotes,
  compareNotes,
  type Pages,
  storagePages,
  watchNotes,
} from './storage-archives-notes';
import {
  sectionNames,
  type StorageSection,
  type StorageSummary,
} from './storage-archives-review';
import type { WorkspaceInfo } from './workspace';
import type { workspaceStorage } from './workspace-storage';

type Device = ReturnType<PluginPreferences['deviceStorage']>;
type Maps = ReturnType<typeof workspaceStorage> & { device: Device };
type MapSection = Extract<
  StoredSection,
  { section: 'device' | 'workspace' | 'user' }
>;
type Comparison = { conflicts: number; unchanged: number; token: string };
const opts = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const selection = opts.extend({
  sections: z.array(z.enum(sectionNames)).min(1).max(sectionNames.length),
  notes: z.array(storageId).min(1).max(16).optional(),
});

function compareMap(storage: Maps, section: MapSection) {
  const values = storage[section.section];
  const missing: MapSection['items'] = [];
  let unchanged = 0,
    conflicts = 0;
  for (const item of section.items) {
    const current = values.get(item.key);
    if (current === undefined) missing.push(item);
    else if (stableText(current) === stableText(item.value)) unchanged++;
    else conflicts++;
  }
  return {
    conflicts,
    unchanged,
    token: JSON.stringify(missing.map(item => item.key)),
    commit() {
      if (missing.length)
        values.transact(() => {
          for (const { key, value } of missing) values.set(key, value);
        });
    },
  };
}

export function storageArchives(
  data: DataContext,
  access: AccessContext,
  get: GetNote,
  storage: Maps,
  confirm?: ConfirmChange,
  nativeSave?: Options['nativeSave']
) {
  const picker = platformFiles(data.lifetime, nativeSave).files;
  const { id, version } = access.entry.manifest;
  let active = false;
  function start(
    ws: WorkspaceInfo,
    raw: z.input<typeof selection>,
    write: boolean
  ) {
    if (active)
      throw new PluginError('busy', 'Finish the current storage archive first');
    const { sections, notes = [], signal: pending } = parse(selection, raw);
    pending?.throwIfAborted();
    unique(sections);
    unique(notes);
    if (
      (sections.includes('documents') && !notes.length) ||
      (notes.length &&
        !sections.includes('documents') &&
        !sections.includes('files'))
    )
      throw new PluginError(
        'invalid',
        'Select the notes for their extension data or files'
      );
    const shared = sections.some(
      section =>
        section === 'workspace' ||
        section === 'documents' ||
        section === 'files'
    );
    const scope = openReviewScope(
      access,
      ws,
      () => {
        active = false;
      },
      [
        'storage',
        write ? 'storage.import' : 'storage.export',
        ...(write && shared ? ['workspace.write' as const] : []),
        ...(notes.length ? ['notes.read' as const] : []),
        ...(notes.length && !write ? ['notes.export' as const] : []),
      ],
      write && shared
    );
    active = true;
    const { session } = scope;
    const { workspace, account, signal } = session;
    const stops = [scope.cancelWith(pending)];
    const stop = () => {
      for (const end of stops.splice(0)) end();
      scope.close();
    };
    const withPages = storagePages(data, access, get, scope, notes, write);
    const authorize = async () => {
      scope.check();
      await requireWorkspace(
        session,
        ...(shared ? ['Workspace_Properties_Read'] : []),
        ...(shared && write ? ['Workspace_Properties_Update'] : [])
      );
      scope.check();
    };
    const ready = async () => {
      await scope.watch();
      await authorize();
      if (shared && write) data.binding.writable();
      for (const key of ['user', 'workspace'] as const) {
        if (
          !session.core.local &&
          (sections.includes(key) ||
            (key === 'workspace' && sections.includes('files')))
        )
          await awaitTables(signal, pending =>
            storage[key].whenSynced({ signal: pending })
          );
      }
      const owner = await digest(
        new TextEncoder().encode(
          JSON.stringify([
            access.host.dataAccount,
            account?.id ?? null,
            workspace.flavour ?? null,
            workspace.id,
            id,
          ])
        )
      );
      scope.check();
      return owner;
    };
    return {
      sections,
      notes,
      scope,
      session,
      signal,
      stop,
      withPages,
      authorize,
      ready,
      stops,
    };
  }
  type Plan = ReturnType<typeof start>;

  async function collect(plan: Plan, owner: string, pages: Pages) {
    const buffer = new StorageBuffer();
    const sections: StoredSection[] = [];
    const { notes, scope, signal } = plan;
    for (const section of plan.sections) {
      scope.check();
      if (section === 'local')
        sections.push(await collectLocal(access, scope, buffer));
      else if (section === 'documents')
        sections.push(await collectNotes(id, scope, pages, buffer));
      else if (section === 'files')
        sections.push(
          await collectFiles(access, scope, pages, storage.blobs, buffer)
        );
      else {
        const items = Object.entries(storage[section].entries()).map(
          ([key, value]) => ({ key, value })
        );
        buffer.measure(items);
        sections.push({ section, items });
      }
    }
    return packStorage(
      { extensionId: id, extensionVersion: version, owner, notes, sections },
      buffer,
      signal
    );
  }

  async function compare(
    plan: Plan,
    archive: StorageArchive,
    section: StoredSection,
    pages: Pages,
    authorize: () => Promise<void>,
    expected?: string
  ): Promise<Comparison> {
    plan.scope.check();
    const write = expected !== undefined;
    const assert = (result: Comparison) => {
      plan.scope.check();
      if (write && (result.conflicts || result.token !== expected))
        throw staleStorage();
    };
    switch (section.section) {
      case 'local':
        return restoreLocal(
          access,
          plan.scope,
          section,
          archive.parts,
          write,
          expected
        );
      case 'documents': {
        const result = await compareNotes(id, plan.scope, pages, section);
        try {
          assert(result);
          if (write) result.commit();
          return {
            conflicts: result.conflicts,
            unchanged: result.unchanged,
            token: result.token,
          };
        } finally {
          result.detach();
        }
      }
      case 'files': {
        const result = compareFiles(
          id,
          plan.scope,
          pages,
          section,
          archive.parts
        );
        assert(result);
        if (expected !== undefined)
          await restoreFiles(
            id,
            plan.scope,
            pages,
            section,
            archive.parts,
            storage.blobs,
            expected,
            authorize
          );
        return result;
      }
      default: {
        const result = compareMap(storage, section);
        assert(result);
        if (write) result.commit();
        return result;
      }
    }
  }

  function preview(
    plan: Plan,
    archive: StorageArchive,
    comparisons: Map<StorageSection, Comparison>
  ) {
    const { signal, scope, notes, session } = plan;
    const restored = new Set<StorageSection>();
    let held: StorageArchive | undefined = archive;
    let saving = false;
    const dispose = () => {
      if (!held) return;
      held = undefined;
      signal.removeEventListener('abort', dispose);
      plan.stop();
    };
    scope.validFor(5 * 60_000);
    signal.addEventListener('abort', dispose, { once: true });
    const summaries: StorageSummary[] = archive.summaries.map(summary => {
      const current = comparisons.get(summary.section);
      if (!current) throw invalidStorage();
      return {
        ...summary,
        conflicts: current.conflicts,
        unchanged: current.unchanged,
      };
    });
    return {
      formatVersion: archive.index.formatVersion,
      extensionVersion: archive.index.extensionVersion,
      bytes: archive.bytes,
      sections: structuredClone(summaries),
      dispose,
      async restore(name: StorageSection, options: z.input<typeof opts> = {}) {
        if (saving)
          throw new PluginError('busy', 'A storage section is being restored');
        if (!held || restored.has(name)) throw staleStorage();
        const file = held;
        const section = file.index.sections.find(s => s.section === name);
        const summary = summaries.find(s => s.section === name);
        const current = comparisons.get(name);
        if (!section || !summary || !current) throw invalidStorage();
        if (current.conflicts)
          throw new PluginError(
            'conflict',
            'Resolve existing storage values first'
          );
        const { signal: pending } = parse(opts, options);
        pending?.throwIfAborted();
        const detach = scope.cancelWith(pending);
        saving = true;
        try {
          const status = await plan.withPages(async (pages, checkNotes) => {
            const authorize = async () => {
              await plan.authorize();
              await checkNotes();
              const now = await compare(plan, file, section, pages, authorize);
              if (now.conflicts || now.token !== current.token)
                throw staleStorage();
            };
            return confirmedChange(access, session, confirm, async () => {
              await authorize();
              return {
                proposal: {
                  kind: 'storage-restore',
                  bytes: file.bytes,
                  digest: file.digest,
                  sections: [summary],
                  notes: name === 'documents' || name === 'files' ? notes : [],
                },
                authorize,
                commit: async () => {
                  await compare(
                    plan,
                    file,
                    section,
                    pages,
                    async () => {
                      await plan.authorize();
                      await checkNotes();
                    },
                    current.token
                  );
                  return 'restored' as const;
                },
              };
            });
          });
          scope.check();
          if (status === 'restored') {
            restored.add(name);
            if (restored.size === summaries.length) dispose();
          }
          return status;
        } finally {
          saving = false;
          detach();
        }
      },
    };
  }

  return {
    async exportArchive(ws: WorkspaceInfo, raw: z.input<typeof selection>) {
      const plan = start(ws, raw, false);
      const { notes, scope, session, signal } = plan;
      try {
        const owner = await plan.ready();
        return await plan.withPages(async (pages, checkNotes) => {
          await watchNotes(scope, notes, plan.stops);
          const fresh = async () => {
            await plan.authorize();
            await checkNotes();
          };
          await fresh();
          const archive = await collect(plan, owner, pages);
          await fresh();
          const { blob, summaries, digest } = archive;
          const status = await confirmedChange(
            access,
            session,
            confirm,
            async () => ({
              proposal: {
                kind: 'storage-archive',
                sections: summaries,
                notes,
                bytes: blob.size,
                digest,
              },
              authorize: async () => {
                await fresh();
                const current = await collect(plan, owner, pages);
                if (current.digest !== digest) throw staleStorage();
                await fresh();
              },
              commit: async () => {
                scope.check();
                return picker.save(id + '.affine-storage', blob, { signal });
              },
            })
          );
          scope.check();
          return { status, sections: summaries, bytes: blob.size };
        });
      } finally {
        plan.stop();
      }
    },
    async previewImport(ws: WorkspaceInfo, raw: z.input<typeof selection>) {
      const plan = start(ws, raw, true);
      const { notes, sections, scope, signal } = plan;
      let retained = false;
      try {
        scope.check();
        const [file] = await picker.pick({
          accept: ['.affine-storage'],
          signal,
        });
        if (!file) return 'cancelled' as const;
        const owner = await plan.ready();
        const archive = await unpackStorage(file, id, owner, signal);
        if (
          notes.length !== archive.index.notes.length ||
          !notes.every(id => archive.index.notes.includes(id)) ||
          sections.length !== archive.index.sections.length ||
          !archive.index.sections.every(item => sections.includes(item.section))
        )
          throw invalidStorage();
        const comparisons = new Map<StorageSection, Comparison>();
        await plan.withPages(async (pages, checkNotes) => {
          await watchNotes(scope, notes, plan.stops);
          await checkNotes();
          for (const item of archive.index.sections) {
            if (item.section === 'files')
              await verifyFiles(item, archive.parts, signal);
            const result = await compare(
              plan,
              archive,
              item,
              pages,
              checkNotes
            );
            comparisons.set(item.section, {
              conflicts: result.conflicts,
              unchanged: result.unchanged,
              token: result.token,
            });
          }
          await plan.authorize();
          await checkNotes();
        });
        scope.check();
        const result = preview(plan, archive, comparisons);
        retained = true;
        return result;
      } finally {
        if (!retained) plan.stop();
      }
    },
  };
}
