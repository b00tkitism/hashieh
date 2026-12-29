import { I18n } from '@affine/i18n';
import type {
  SubmissionDraft,
  SubmissionEndpoint,
} from '@affine/realtime/record-submissions';

import { currentLanguage } from './i18n';
import { literal } from './record-bulk-review';
import type { DecisionField } from './ui';

export type RecordSubmissionProposal = {
  kind: 'record-submission';
  owner: string;
  origin: string;
} & (
  | { action: 'enable'; draft: SubmissionDraft; generated: string[] }
  | { action: 'revoke'; before: SubmissionEndpoint }
);

export function submissionQuestion(change: RecordSubmissionProposal) {
  return {
    title: I18n['com.affine.plugins.confirm.submission-title'](),
    message:
      change.action === 'enable'
        ? I18n['com.affine.plugins.confirm.submission-effect']()
        : I18n['com.affine.plugins.confirm.submission-stop'](),
    confirmLabel:
      change.action === 'enable'
        ? I18n['com.affine.plugins.confirm.submission-enable']()
        : I18n['com.affine.plugins.confirm.submission-revoke'](),
  };
}

export function submissionFields(change: RecordSubmissionProposal) {
  const item = change.action === 'enable' ? change.draft : change.before;
  const audience =
    item.audience === 'anonymous'
      ? I18n['com.affine.plugins.confirm.submission-anonymous']()
      : item.audience === 'invited'
        ? I18n['com.affine.plugins.confirm.submission-invited']()
        : I18n['com.affine.plugins.confirm.submission-signed-in']();
  const details: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.submission-endpoint'](),
      value: change.origin,
      id: change.action === 'revoke' ? change.before.endpoint : undefined,
    },
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: item.type,
    },
    {
      label: I18n['com.affine.plugins.confirm.submission-audience'](),
      value: audience,
      id: change.action === 'enable' ? change.draft.inviteEmail : undefined,
    },
    {
      label: I18n['com.affine.plugins.confirm.submission-fields'](),
      value: item.fields.join(', '),
    },
    {
      label: I18n['com.affine.plugins.confirm.submission-limit'](),
      value: String(item.limit),
    },
    {
      label: I18n['com.affine.plugins.confirm.submission-expires'](),
      value: new Date(item.expiresAt).toLocaleString(currentLanguage()),
    },
  ];
  if (change.action === 'enable') {
    const fixed = Object.entries(change.draft.fixed ?? {});
    const none = I18n['com.affine.plugins.confirm.submission-none']();
    details.push(
      {
        label: I18n['com.affine.plugins.confirm.submission-owner'](),
        value: change.owner,
      },
      {
        label: I18n['com.affine.plugins.confirm.submission-generated'](),
        value: change.generated.join(', ') || none,
      }
    );
    const label = I18n['com.affine.plugins.confirm.submission-fixed']();
    if (!fixed.length) details.push({ label, value: none });
    for (const [key, value] of fixed)
      details.push({
        label: label + ' · ' + key,
        value: literal(value),
      });
  }
  return details;
}
