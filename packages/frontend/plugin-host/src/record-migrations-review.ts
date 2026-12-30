import { I18n } from '@affine/i18n';
import type { MigrationSpec } from '@affine/realtime/record-migration';

import type { DecisionField } from './ui';

export type MigrationProposal = MigrationSpec & {
  kind: 'record-migration';
  shared: boolean;
  type: string;
  total: number;
  completed: number;
  toVersion: number;
  optional: string[];
};

export function migrationQuestion(change: MigrationProposal) {
  return change.direction === 'rollback'
    ? {
        title: I18n['com.affine.plugins.confirm.migration-rollback-title'](),
        message: I18n['com.affine.plugins.confirm.migration-rollback-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.migration-rollback'](),
      }
    : {
        title: I18n['com.affine.plugins.confirm.migration-title'](),
        message: I18n['com.affine.plugins.confirm.migration-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.migration-apply'](),
      };
}

export function migrationFields(change: MigrationProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: change.type,
    },
    {
      label: I18n['com.affine.plugins.confirm.migration-version'](),
      value: String(change.fromVersion) + ' → ' + String(change.toVersion),
    },
    {
      label: I18n['com.affine.plugins.confirm.migration-progress'](),
      value: String(change.completed) + ' / ' + String(change.total),
    },
  ];
  if (change.renames.length)
    fields.push({
      label: I18n['com.affine.plugins.confirm.migration-renames'](),
      value: change.renames.map(({ from, to }) => from + ' → ' + to).join('\n'),
    });
  if (change.optional.length)
    fields.push({
      label: I18n['com.affine.plugins.confirm.migration-additions'](),
      value: change.optional.join(', '),
    });
  if (change.shared)
    fields.push({
      label: I18n['com.affine.plugins.confirm.sync-cursor'](),
      value: I18n['com.affine.plugins.confirm.migration-checkpoints'](),
    });
  return fields;
}
