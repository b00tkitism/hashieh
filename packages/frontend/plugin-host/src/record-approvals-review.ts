import { I18n } from '@affine/i18n';
import type { ApprovalChange } from '@affine/realtime/record-approval';

import { plainText } from './ai-schema';
import {
  recordBulkFields,
  type RecordBulkProposal,
} from './record-bulk-review';
import type { DecisionField } from './ui';

type Identity = { id: string; name: string };

export type ApprovalProposal = {
  kind: 'record-approval';
  action: ApprovalChange['kind'];
  type: string;
  id: string;
  revision: string;
  requester: Identity;
  reviewers: Identity[];
  required: number;
  expiresAt: number;
  reason?: string;
  rows: RecordBulkProposal['rows'];
};

export function approvalQuestion({ action }: ApprovalProposal) {
  const confirmLabel = {
    submit: I18n['com.affine.plugins.confirm.approval-submit'](),
    revise: I18n['com.affine.plugins.confirm.approval-revise'](),
    approve: I18n['com.affine.plugins.confirm.approval-accept'](),
    reject: I18n['com.affine.plugins.confirm.approval-reject'](),
    withdraw: I18n['com.affine.plugins.confirm.approval-withdraw'](),
    cancel: I18n['com.affine.plugins.confirm.approval-cancel'](),
  }[action];
  return {
    title: I18n['com.affine.plugins.confirm.approval-title'](),
    confirmLabel,
    message:
      action === 'revise'
        ? I18n['com.affine.plugins.confirm.approval-revise-detail']()
        : I18n['com.affine.plugins.confirm.approval-detail'](),
  };
}

export function approvalFields(change: ApprovalProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.approval-target'](),
      value: change.id,
      id: change.revision,
    },
    {
      label: I18n['com.affine.plugins.confirm.approval-requester'](),
      value: plainText(change.requester.name, 180),
      id: change.requester.id,
    },
    ...change.reviewers.map(({ name, id }) => ({
      label: I18n['com.affine.plugins.confirm.approval-reviewers'](),
      value: plainText(name, 180),
      id,
    })),
    {
      label: I18n['com.affine.plugins.confirm.approval-count'](),
      value: String(change.required) + ' / ' + String(change.reviewers.length),
    },
    {
      label: I18n['com.affine.plugins.confirm.approval-deadline'](),
      value: new Date(change.expiresAt).toISOString(),
    },
  ];
  if (change.reason)
    fields.push({
      label: I18n['com.affine.plugins.confirm.approval-reason'](),
      value: change.reason,
    });
  fields.push(
    ...recordBulkFields({
      kind: 'record-bulk',
      undo: false,
      atomic: true,
      rows: change.rows,
    })
  );
  return fields;
}
