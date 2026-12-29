import { I18n } from '@affine/i18n';
import type { RecordCell } from '@affine/realtime/records';

import type { BulkRow } from './record-bulk-data';
import type { DecisionField } from './ui';

export type RecordBulkProposal = {
  kind: 'record-bulk';
  undo: boolean;
  atomic?: boolean;
  rows: {
    id: string;
    type: string;
    action: 'create' | 'update';
    before: BulkRow['before'];
    after: BulkRow['after'];
  }[];
};

export function recordBulkQuestion({ undo, atomic }: RecordBulkProposal) {
  if (atomic)
    return {
      title: I18n['com.affine.plugins.confirm.atomic-title'](),
      confirmLabel: I18n['com.affine.plugins.confirm.atomic-apply'](),
      message: I18n['com.affine.plugins.confirm.atomic-detail'](),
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

export function recordBulkFields({ rows, undo }: RecordBulkProposal) {
  const fields: DecisionField[] = [];
  for (const row of rows) {
    fields.push({
      label: undo
        ? I18n['com.affine.plugins.confirm.bulk-undo']()
        : row.action === 'create'
          ? I18n['com.affine.plugins.confirm.bulk-create']()
          : I18n['com.affine.plugins.confirm.bulk-update'](),
      value: row.type,
      id: row.id,
    });
    if (row.action === 'update')
      fields.push({
        label: I18n['com.affine.plugins.isolated.before'](),
        value: literal(row.before),
      });
    fields.push({
      label: I18n['com.affine.plugins.isolated.after'](),
      value: literal(row.after),
    });
  }
  return fields;
}
