import {
  type ChoiceOptions,
  choiceOptions,
  optionsFor,
} from '@affine/realtime/record-scope-policy';
import type {
  PolicyRequest,
  RecordData,
  RecordIdentity,
  RecordIssue,
  RecordResult,
} from '@affine/realtime/records';

import type { Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';

type Publish = Extract<PolicyRequest['task'], { action: 'authorize' }>;
type ChoiceState = {
  scope_key: string;
  type_id: string;
  field_id: string;
  options: ChoiceOptions;
};

// Never replace or silently drop a known ID. Existing rows, saved filters,
// decisions and history all carry IDs. Renames and ordering are metadata.
// A retired label is frozen for readers of earlier revisions.
function preserves(previous: ChoiceOptions, options: ChoiceOptions) {
  const byId = new Map(options.map(o => [o.id, o]));
  return previous.every(old => {
    const next = byId.get(old.id);
    return next && (!old.retired || (next.retired && old.label === next.label));
  });
}

// The authorization row is locked before checking this ledger. A scope
// removed from a policy leaves its IDs reserved if it is published again.
export async function planChoiceSets(
  tx: Transaction,
  { workspaceId: w, extensionId: e }: RecordIdentity,
  task: Publish,
  onlyScope?: string
): Promise<ChoiceState[] | undefined> {
  const scopes = new Map(
    (task.policy.scopes ?? [])
      .filter(s => !onlyScope || s.key === onlyScope)
      .map(s => [s.key, s])
  );
  if (!scopes.size) return [];
  const types = new Map(task.definitions.map(d => [d.type, d]));
  const rows = await tx.$queryRaw<ChoiceState[]>`
    SELECT scope_key,type_id,field_id,options FROM extension_record_choice_sets
    WHERE workspace_id=${w} AND extension_id=${e}
      AND scope_key IN (SELECT jsonb_array_elements_text(${JSON.stringify([...scopes.keys()])}::jsonb))
      AND type_id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...types.keys()])}::jsonb))`;
  const prior = new Map<string, ChoiceOptions>();
  const key = (scope: string, type: string, field: string) =>
    [scope, type, field].join('.');
  for (const row of rows) {
    const scope = scopes.get(row.scope_key);
    const field = types
      .get(row.type_id)
      ?.fields.find(f => f.key === row.field_id);
    if (!scope || !field) continue;
    // Publication reserves IDs even before prepare creates a stored type.
    // Switching the same field to static choices would skip its tombstones.
    if (!field.runtimeChoices) return;
    const previous = choiceOptions.parse(row.options);
    if (!preserves(previous, optionsFor(scope, row.type_id, field))) return;
    prior.set(key(scope.key, row.type_id, row.field_id), previous);
  }
  const edits: ChoiceState[] = [];
  for (const scope of scopes.values()) {
    for (const set of scope.choices ?? []) {
      const old = prior.get(key(scope.key, set.type, set.field));
      if (JSON.stringify(old) !== JSON.stringify(set.options)) {
        edits.push({
          scope_key: scope.key,
          type_id: set.type,
          field_id: set.field,
          options: set.options,
        });
      }
    }
  }
  return edits;
}

export async function saveChoiceSets(
  tx: Transaction,
  { workspaceId: w, extensionId: e }: RecordIdentity,
  revision: string,
  edits: ChoiceState[]
) {
  if (!edits.length) return;
  await tx.$executeRaw`
    INSERT INTO extension_record_choice_sets
      (workspace_id, extension_id, scope_key, type_id, field_id, revision, options)
    SELECT ${w},${e},scope_key,type_id,field_id,${revision}::uuid,options
      FROM jsonb_to_recordset(${JSON.stringify(edits)}::jsonb)
        AS changes(scope_key text, type_id text, field_id text, options jsonb)
    ON CONFLICT(workspace_id,extension_id,scope_key,type_id,field_id)
    DO UPDATE SET revision=EXCLUDED.revision, options=EXCLUDED.options`;
}

// Unchanged retired IDs can stay on an existing row. New selections and
// entries into a different scope must be active in the destination.
export function checkChoices(
  rights: RecordRights,
  row: RecordData,
  before: RecordData | undefined,
  entry: boolean
): RecordResult | undefined {
  const issues: RecordIssue[] = [];
  for (const field of rights.schema.fields) {
    if (!field.runtimeChoices) continue;
    const value = row.values[field.key];
    if (value === undefined || (!entry && value === before?.values[field.key]))
      continue;
    const scope = rights.scopeForRecord(row.id);
    if (!scope || !rights.can('view', row.id, field.key)) return forbidden;
    if (
      !optionsFor(scope, row.type, field).some(
        o => o.id === value && !o.retired
      )
    )
      issues.push({ field: field.key, code: 'choice' });
  }
  return issues.length ? { status: 'invalid', issues } : undefined;
}
