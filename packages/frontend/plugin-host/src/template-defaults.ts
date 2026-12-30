import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import {
  type ConfirmChange,
  confirmedChange,
  stale,
  type TemplateReview,
} from './confirmed-change';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import { isTemplate } from './templates';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const version = z.object({ version: z.string().min(1).max(128) });
const selection = z.string().refine(validId).nullable().optional();
const patch = z
  .object({
    page: selection,
    journal: selection,
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine(value => Object.values(value).some(v => v !== undefined));
type Patch = z.infer<typeof patch>;
type Selection =
  | { status: 'set'; id: string }
  | { status: 'none' | 'unavailable' };
type Defaults = {
  version: string;
  page: Selection;
  journal: Selection;
  enabled: boolean;
};

function publicSettings(revision: string, settings: TemplateReview): Defaults {
  const choice = (value: TemplateReview['page']): Selection =>
    value === 'unavailable'
      ? { status: 'unavailable' }
      : value
        ? { status: 'set', id: value.id }
        : { status: 'none' };
  return {
    version: revision,
    page: choice(settings.page),
    journal: choice(settings.journal),
    enabled: settings.enabled,
  };
}

function values(docs: CoreDocuments) {
  const { version, settings } = docs.personalTemplates.read();
  const {
    pageTemplateId: page,
    journalTemplateId: journal,
    enablePageTemplate: enabled,
  } = settings;
  if (
    (page !== undefined && typeof page !== 'string') ||
    (journal !== undefined && typeof journal !== 'string') ||
    (enabled !== undefined && typeof enabled !== 'boolean')
  )
    throw unavailable();
  return {
    version,
    page: page || null,
    journal: journal || null,
    enabled: enabled ?? false,
  };
}

function nativePatch(
  changes: Patch,
  before: TemplateReview,
  after: TemplateReview
) {
  // A caller can submit a whole form. Leave unchanged registers alone
  // so concurrent edits to those fields still merge on another device.
  return {
    ...(changes.page === undefined ||
    JSON.stringify(before.page) === JSON.stringify(after.page)
      ? {}
      : { pageTemplateId: changes.page ?? undefined }),
    ...(changes.journal === undefined ||
    JSON.stringify(before.journal) === JSON.stringify(after.journal)
      ? {}
      : { journalTemplateId: changes.journal ?? undefined }),
    ...(changes.enabled === undefined || before.enabled === after.enabled
      ? {}
      : { enablePageTemplate: changes.enabled }),
  };
}

/** Resolve only the old and proposed choices. Never put a restricted
 * identifier into the return value or the host's decision dialog. */
async function inspect(
  data: DataContext,
  session: AccessSession,
  docs: CoreDocuments,
  validate: () => void,
  table: string,
  changes: Patch = {},
  expected?: string
) {
  const { workspace } = session;
  await requireWorkspace(session, 'Workspace_Properties_Read');
  validate();
  const initial = values(docs);
  if (expected !== undefined && expected !== initial.version) throw stale();
  const page = changes.page === undefined ? initial.page : changes.page;
  const journal =
    changes.journal === undefined ? initial.journal : changes.journal;
  const enabled = changes.enabled ?? initial.enabled;
  const ids = [initial.page, initial.journal, page, journal].filter(
    (id): id is string => validId(id) && id !== workspace.id
  );
  const allowed = await readableSubset(session, ids);
  await readyMetadata(session, docs, 0, [table]);
  const choice = (
    id: string | null,
    requested = false
  ): TemplateReview['page'] => {
    if (!id) return null;
    if (!allowed.has(id) || isDenied(data.binding, workspace, id)) {
      if (requested) throw denied();
      return 'unavailable';
    }
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    if (!meta || meta.trash || !workspace.docCollection.docs.has(id)) {
      if (requested) throw new PluginError('not_found', 'Template unavailable');
      return 'unavailable';
    }
    if (!isTemplate(docs, id)) {
      if (requested)
        throw new PluginError('invalid', 'Select a note marked as a template');
      return 'unavailable';
    }
    if (typeof (meta.title ?? '') !== 'string') throw unavailable();
    return { id, name: meta.title ?? '' };
  };
  const describe = () => {
    validate();
    if (
      docs.personalTemplates.table() !== table ||
      values(docs).version !== initial.version
    )
      throw stale();
    return {
      kind: 'template-defaults' as const,
      before: {
        page: choice(initial.page),
        journal: choice(initial.journal),
        enabled: initial.enabled,
      },
      after: {
        page: choice(
          page,
          changes.page !== undefined ||
            (enabled && (!initial.enabled || (!journal && !!initial.journal)))
        ),
        journal: choice(journal, changes.journal !== undefined),
        enabled,
      },
    };
  };
  const proposal = describe();
  return {
    proposal,
    revision: initial.version,
    check() {
      if (JSON.stringify(describe()) !== JSON.stringify(proposal))
        throw stale();
    },
  };
}

async function loadTable(
  session: AccessSession,
  docs: CoreDocuments,
  validate: () => void
) {
  const table = docs.personalTemplates.table();
  await awaitTables(session.signal, pending =>
    session.workspace.engine.doc.waitForDocLoaded(table, pending)
  );
  await readyMetadata(session, docs, 5000, [table]);
  validate();
  if (table !== docs.personalTemplates.table()) throw stale();
  return table;
}

export function templateDefaultsAPI(
  data: DataContext,
  access: AccessContext,
  confirm?: ConfirmChange
) {
  return {
    async defaults(
      ws: WorkspaceInfo,
      input: z.infer<typeof options> = {}
    ): Promise<Defaults> {
      const { signal } = parse(options, input);
      return withMetadata(
        data,
        access,
        ws,
        'templates.read',
        signal,
        async (session, docs, validate) => {
          const table = await loadTable(session, docs, validate);
          const info = await inspect(data, session, docs, validate, table);
          info.check();
          return publicSettings(info.revision, info.proposal.before);
        }
      );
    },
    async requestDefaults(
      ws: WorkspaceInfo,
      ref: z.infer<typeof version>,
      input: Patch,
      opts: z.infer<typeof options> = {}
    ): Promise<Defaults | 'cancelled'> {
      const { signal } = parse(options, opts);
      const expected = parse(version, ref).version;
      const changes = parse(patch, input);
      for (const id of [changes.page, changes.journal]) if (id) checkId(ws, id);
      return withMetadata(
        data,
        access,
        ws,
        ['templates.read', 'templates.manage'],
        signal,
        async (session, docs, validate) => {
          const table = await loadTable(session, docs, validate);
          const current = () =>
            inspect(data, session, docs, validate, table, changes, expected);
          return confirmedChange(access, session, confirm, async () => {
            const review = await current();
            review.check();
            return {
              proposal: review.proposal,
              authorize: async () => {
                const latest = await current();
                latest.check();
                if (
                  JSON.stringify(latest.proposal) !==
                  JSON.stringify(review.proposal)
                )
                  throw stale();
              },
              commit: async () => {
                review.check();
                const { before, after } = review.proposal;
                if (JSON.stringify(before) === JSON.stringify(after))
                  return publicSettings(expected, before);
                docs.personalTemplates.update(
                  nativePatch(changes, before, after)
                );
                const { version: next } = values(docs);
                await whenSaved(data, session.workspace, [table]);
                // The device save may have outlasted the right to see any
                // of these templates, even a choice that did not change.
                await readyMetadata(session, docs, 5000, [table]);
                const saved = await inspect(
                  data,
                  session,
                  docs,
                  validate,
                  table,
                  {},
                  next
                );
                saved.check();
                return publicSettings(next, saved.proposal.before);
              },
            };
          });
        }
      );
    },
  };
}
