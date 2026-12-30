import { I18n } from '@affine/i18n';
import type { EdgeChange } from '@affine/realtime/record-edges';
import type { RecordCell } from '@affine/realtime/records';

import type { BulkRow } from './record-bulk-data';
import { edgeFields } from './record-edge-review';
import type { DecisionField } from './ui';

export type RecordBulkProposal = {
  kind: 'record-bulk';
  undo: boolean;
  atomic?: boolean;
  relationships?: { type: string; change: EdgeChange }[];
  rows: {
    id: string;
    type: string;
    action: 'create' | 'update' | 'move' | 'remove';
    before: BulkRow['before'];
    after: BulkRow['after'];
  }[];
};

export function recordBulkQuestion({ undo, atomic, rows }: RecordBulkProposal) {
  if (atomic)
    return {
      title: I18n['com.affine.plugins.confirm.atomic-title'](),
      confirmLabel: I18n['com.affine.plugins.confirm.atomic-apply'](),
      message: rows.some(r => r.action === 'remove')
        ? I18n['com.affine.plugins.confirm.atomic-delete-detail']()
        : I18n['com.affine.plugins.confirm.atomic-detail'](),
    };
  return {
    title: I18n['com.affine.plugins.confirm.bulk-title'](),
    confirmLabel: undo
      ? I18n['com.affine.plugins.confirm.bulk-undo']()
      : I18n['com.affine.plugins.confirm.bulk-apply'](),
    message: I18n['com.affine.plugins.confirm.bulk-detail'](),
  };
}

// Preserve the exact old and new values without allowing direction controls
// in user text to reorder the keys or obscure a changed value.
export function literal(values: BulkRow['after'] | RecordCell | null) {
  return JSON.stringify(values).replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

export function recordBulkFields({
  rows,
  undo,
  relationships,
}: RecordBulkProposal) {
  const fields: DecisionField[] = [];
  for (const row of rows) {
    fields.push({
      label: undo
        ? I18n['com.affine.plugins.confirm.bulk-undo']()
        : row.action === 'remove'
          ? I18n['com.affine.plugins.confirm.record-remove-apply']()
          : row.action === 'move'
            ? I18n['com.affine.plugins.confirm.atomic-move']()
            : row.action === 'create'
              ? I18n['com.affine.plugins.confirm.bulk-create']()
              : I18n['com.affine.plugins.confirm.bulk-update'](),
      value: row.type,
      id: row.id,
    });
    if (row.action !== 'create')
      fields.push({
        label: I18n['com.affine.plugins.isolated.before'](),
        value: literal(row.before),
      });
    if (row.action !== 'remove')
      fields.push({
        label: I18n['com.affine.plugins.isolated.after'](),
        value: literal(row.after),
      });
  }
  for (const { type, change } of relationships ?? []) {
    fields.push({
      label:
        change.operation === 'link'
          ? I18n['com.affine.plugins.confirm.edge-link']()
          : I18n['com.affine.plugins.confirm.edge-unlink'](),
      value: type,
    });
    fields.push(
      ...edgeFields({
        kind: 'record-edge',
        type,
        changes: [change],
        missing: [],
      })
    );
  }
  return fields;
}
