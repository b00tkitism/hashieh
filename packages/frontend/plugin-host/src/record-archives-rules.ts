import {
  type RecordType,
  type RecordValues,
  validateRelationship,
} from '@affine/realtime/records';

import { unavailable } from './access-session';
import { PluginError } from './errors';
import { invalidArchive } from './record-archives-format';
import type { ImportRow } from './record-archives-map';
import type { BulkRun } from './record-bulk-data';
import type { BulkScope } from './record-bulk-scope';

const blocked = () =>
  new PluginError(
    'version',
    'A protected workflow state needs administrator-assisted restoration'
  );

/** A currently legal record can have been created under earlier conditions.
 * Check the resulting relationship, including skipped and merged targets,
 * before restoring the first page. Every actual write runs the checks again. */
export async function verifyRestoreRules(
  scope: BulkScope,
  definition: (type: string) => RecordType,
  run: BulkRun,
  rows: ImportRow[],
  restricted: ImportRow[],
  duplicates: 'reject' | 'skip' | 'merge'
) {
  const { signal, workspace } = scope.session;
  const missingInitial = new Set(restricted);
  const targets = new Map(
    rows.filter(r => !r.deferred).map(row => [row.type + '/' + row.id, row])
  );
  async function current(row: ImportRow) {
    try {
      const reply = await run(
        { id: workspace.id },
        definition(row.type),
        { action: 'get', id: row.id },
        { signal },
        undefined,
        scope.check
      );
      if (reply.status !== 'ok') throw unavailable();
      return reply.record.values;
    } catch (error) {
      if (error instanceof PluginError && error.code === 'not_found')
        return undefined;
      throw error;
    }
  }
  const affected = rows.filter(
    row =>
      missingInitial.has(row) ||
      definition(row.type).checks?.rules.some(
        rule => rule.kind === 'related' && Object.hasOwn(row.values, rule.field)
      )
  );
  async function check(row: ImportRow) {
    const spec = definition(row.type);
    if (missingInitial.has(row) || duplicates === 'skip') {
      const before = await current(row);
      if (!before && missingInitial.has(row)) throw blocked();
      if (before && duplicates === 'skip') return;
    }
    for (const rule of spec.checks?.rules ?? []) {
      if (rule.kind !== 'related') continue;
      const id = row.values[rule.field];
      if (typeof id !== 'string') continue;
      const targetType = spec.fields.find(
        f => f.key === rule.field
      )?.targetType;
      const target = targets.get(targetType + '/' + id);
      if (!target) throw invalidArchive();
      let values: RecordValues = target.values;
      if (duplicates === 'skip') values = (await current(target)) ?? values;
      else if (
        duplicates === 'merge' &&
        !Object.hasOwn(values, rule.targetField)
      )
        values = { ...(await current(target)), ...values };
      if (validateRelationship(spec, rule.field, values)) throw blocked();
    }
  }
  for (let at = 0; at < affected.length; at += 4) {
    scope.check();
    await Promise.all(affected.slice(at, at + 4).map(check));
  }
}
