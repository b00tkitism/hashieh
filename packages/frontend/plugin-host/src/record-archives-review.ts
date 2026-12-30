import { I18n } from '@affine/i18n';

import type { DecisionField } from './ui';

export type RecordArchiveProposal = (
  | {
      kind: 'record-archive';
      warnings: ('transition' | 'references' | 'retired')[];
    }
  | { kind: 'record-import-files' }
) & {
  types: string[];
  records: number;
  relationships?: number;
  files: number;
  bytes: number;
  uploads?: {
    type: string;
    id: string;
    field: string;
    mime: string;
    size: number;
    digest: string;
  }[];
};

export function archiveQuestion(change: RecordArchiveProposal) {
  if (change.kind === 'record-import-files') {
    return {
      title: I18n['com.affine.plugins.confirm.record-archive-import-title'](),
      message:
        I18n['com.affine.plugins.confirm.record-archive-import-detail'](),
      confirmLabel: I18n['com.affine.plugins.confirm.record-archive-restore'](),
    };
  }
  return {
    title: I18n['com.affine.plugins.confirm.record-archive-title'](),
    message: [
      I18n['com.affine.plugins.confirm.record-archive-detail'](),
      ...change.warnings.map(value =>
        value === 'transition'
          ? I18n['com.affine.plugins.confirm.record-archive-transition']()
          : value === 'retired'
            ? I18n['com.affine.plugins.confirm.record-archive-retired']()
            : I18n['com.affine.plugins.confirm.record-archive-reference']()
      ),
    ].join(' '),
    confirmLabel: I18n['com.affine.plugins.confirm.record-archive-save'](),
  };
}

export function archiveFields(change: RecordArchiveProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.record-archive-types'](),
      value: change.types.join(', '),
    },
    {
      label: I18n['com.affine.plugins.confirm.record-archive-rows'](),
      value: String(change.records),
    },
    {
      label: I18n['com.affine.plugins.confirm.record-archive-files'](),
      value: String(change.files),
    },
    {
      label: I18n['com.affine.plugins.confirm.record-archive-bytes'](),
      value: String(change.bytes),
    },
  ];
  if (change.relationships)
    fields.push({
      label: I18n['com.affine.plugins.confirm.edge-count'](),
      value: String(change.relationships),
    });
  for (const item of change.uploads ?? []) {
    fields.push({
      label: item.type + '.' + item.field,
      value:
        item.mime +
        ' · ' +
        String(item.size) +
        ' ' +
        I18n['com.affine.plugins.confirm.record-archive-bytes'](),
      id: item.id + ' · SHA-256 ' + item.digest,
    });
  }
  return fields;
}
