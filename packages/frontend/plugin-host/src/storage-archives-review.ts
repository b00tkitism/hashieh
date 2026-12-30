import { I18n } from '@affine/i18n';

import type { DecisionField } from './ui';

export const sectionNames = [
  'device',
  'local',
  'user',
  'workspace',
  'documents',
  'files',
] as const;
export type StorageSection = (typeof sectionNames)[number];
export type StorageSummary = {
  section: StorageSection;
  entries: number;
  history: number;
  bytes: number;
  conflicts: number;
  unchanged: number;
};
export type StorageProposal = (
  | { kind: 'storage-archive' }
  | { kind: 'storage-restore' }
) & {
  sections: StorageSummary[];
  notes: string[];
  bytes: number;
  digest: string;
};

export function storageQuestion(change: StorageProposal) {
  return change.kind === 'storage-archive'
    ? {
        title: I18n['com.affine.plugins.confirm.storage-archive-title'](),
        message: I18n['com.affine.plugins.confirm.storage-archive-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.record-archive-save'](),
      }
    : {
        title: I18n['com.affine.plugins.confirm.storage-restore-title'](),
        message: I18n['com.affine.plugins.confirm.storage-restore-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.storage-restore'](),
      };
}

export function storageFields(change: StorageProposal) {
  const title = {
    device: I18n['com.affine.plugins.confirm.storage-device'](),
    local: I18n['com.affine.plugins.confirm.storage-local'](),
    workspace: I18n['com.affine.plugins.confirm.storage-workspace'](),
    user: I18n['com.affine.plugins.confirm.storage-user'](),
    documents: I18n['com.affine.plugins.confirm.storage-documents'](),
    files: I18n['com.affine.plugins.confirm.storage-files'](),
  };
  const fields: DecisionField[] = change.sections.map(
    ({ section, entries, history, bytes, unchanged }) => ({
      label: title[section],
      value: [
        String(entries - unchanged) +
          ' ' +
          (section === 'files'
            ? I18n['com.affine.plugins.confirm.record-archive-files']()
            : I18n['com.affine.plugins.confirm.record-archive-rows']()),
        ...(history
          ? [
              String(history) +
                ' ' +
                I18n['com.affine.plugins.confirm.storage-history'](),
            ]
          : []),
        String(bytes) +
          ' ' +
          I18n['com.affine.plugins.confirm.record-archive-bytes'](),
      ].join(' · '),
    })
  );
  for (const id of change.notes)
    fields.push({ label: title.documents, value: id });
  fields.push({
    label: I18n['com.affine.plugins.confirm.record-archive-bytes'](),
    value: String(change.bytes),
    id: 'SHA-256 ' + change.digest,
  });
  return fields;
}
