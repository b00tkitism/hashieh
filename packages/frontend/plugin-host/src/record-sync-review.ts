import { I18n } from '@affine/i18n';

import {
  recordBulkFields,
  type RecordBulkProposal,
} from './record-bulk-review';
import type { DecisionField } from './ui';

export type RecordSyncProposal = {
  kind: 'record-sync';
  type: string;
  source: string;
  origin: string;
  prior: string | null;
  cursor: string | null;
  binding?: { id: string; externalId: string; unlink: boolean };
  row?: RecordBulkProposal['rows'][number];
};

export function syncQuestion() {
  return {
    title: I18n['com.affine.plugins.confirm.record-sync'](),
    message: I18n['com.affine.plugins.confirm.atomic-detail'](),
    confirmLabel: I18n['com.affine.plugins.confirm.atomic-apply'](),
  };
}

export function syncFields(change: RecordSyncProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: change.type,
    },
    {
      label: I18n['com.affine.plugins.confirm.sync-source'](),
      value: change.source,
    },
    {
      label: I18n['com.affine.plugins.confirm.sync-origin'](),
      value: change.origin,
    },
    {
      label: I18n['com.affine.plugins.confirm.sync-cursor'](),
      value:
        JSON.stringify(change.prior) + ' → ' + JSON.stringify(change.cursor),
    },
  ];
  if (change.binding) {
    const { id, externalId, unlink } = change.binding;
    fields.push({
      label: unlink
        ? I18n['com.affine.plugins.confirm.sync-unbind']()
        : I18n['com.affine.plugins.confirm.sync-bind'](),
      value: externalId,
      id,
    });
  }
  if (change.row)
    fields.push(
      ...recordBulkFields({
        kind: 'record-bulk',
        undo: false,
        atomic: true,
        rows: [change.row],
      })
    );
  return fields;
}
