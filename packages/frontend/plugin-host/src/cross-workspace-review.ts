import { I18n } from '@affine/i18n';

import { plainText } from './ai-schema';
import { currentLanguage } from './i18n';
import type { CrossReview, NoteLabel } from './scoped-notes-model';
import type { DecisionField } from './ui';

export type CopyProposal = CrossReview & {
  kind: 'copy-request';
  source: NoteLabel;
  originAccount?: NoteLabel;
  original: NoteLabel;
  created: NoteLabel;
  preview: string;
  records: boolean;
  bytes: number;
  blocks: number;
  files: { name: string; size: number; type: string }[];
};

export function copyFields(change: CopyProposal): DecisionField[] {
  const count = new Intl.NumberFormat(currentLanguage());
  const workspace = (label: string, value: NoteLabel, site: string) => ({
    label,
    id: value.id,
    value:
      [plainText(value.label, 180), plainText(site, 256)]
        .filter(Boolean)
        .join(' · ') || '—',
  });
  const doc = ({ id, label }: NoteLabel) => ({
    label: I18n['com.affine.plugins.confirm.doc'](),
    id,
    value: plainText(label, 180) || I18n.Untitled(),
  });
  const fields: DecisionField[] = [
    workspace(
      I18n['com.affine.plugins.scope.source'](),
      change.source,
      change.sourceSite
    ),
    ...(change.originAccount
      ? [
          {
            label: I18n['com.affine.plugins.confirm.account'](),
            id: plainText(change.originAccount.id, 512),
            value: plainText(change.originAccount.label, 180),
          },
        ]
      : []),
    doc(change.original),
    workspace(
      I18n['com.affine.plugins.workspace-destination'](),
      change.destination,
      change.destinationSite
    ),
    doc(change.created),
    {
      label: I18n['com.affine.plugins.scope.copy-preview'](),
      value: plainText(change.preview, 512) || '—',
    },
    {
      label: I18n['com.affine.plugins.scope.copy-blocks'](),
      value:
        count.format(change.blocks) +
        ' · ' +
        I18n['com.affine.plugins.scope.copy-full'](),
    },
    {
      label: I18n['com.affine.plugins.scope.copy-size'](),
      value: count.format(change.bytes),
    },
    {
      label: I18n['com.affine.plugins.scope.copy-files'](),
      value: count.format(change.files.length),
    },
  ];
  for (const file of change.files)
    fields.push({
      label:
        plainText(file.name, 256) ||
        I18n['com.affine.plugins.confirm.transfer-file'](),
      value: [
        plainText(file.type, 128),
        I18n['com.affine.plugins.scope.copy-size']() +
          ' · ' +
          count.format(file.size),
      ]
        .filter(Boolean)
        .join(' · '),
    });
  if (change.records)
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-warnings'](),
      value: I18n['com.affine.plugins.scope.copy-records'](),
    });
  return fields;
}
