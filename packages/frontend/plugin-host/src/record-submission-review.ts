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
  | {
      action: 'renew';
      draft: SubmissionDraft;
      generated: string[];
      before: SubmissionEndpoint;
    }
  | { action: 'rotate' | 'suspend' | 'revoke'; before: SubmissionEndpoint }
);

export function submissionQuestion(change: RecordSubmissionProposal) {
  const title = I18n['com.affine.plugins.confirm.submission-title']();
  switch (change.action) {
    case 'enable':
      return {
        title,
        message: change.draft.persistent
          ? I18n['com.affine.plugins.confirm.submission-persistent-effect']()
          : I18n['com.affine.plugins.confirm.submission-effect'](),
        confirmLabel: I18n['com.affine.plugins.confirm.submission-enable'](),
      };
    case 'renew':
      return {
        title,
        message: I18n['com.affine.plugins.confirm.submission-renewal-effect'](),
        confirmLabel: I18n['com.affine.plugins.confirm.submission-renew'](),
      };
    case 'rotate':
      return {
        title,
        message: I18n['com.affine.plugins.confirm.submission-rotate-effect'](),
        confirmLabel: I18n['com.affine.plugins.confirm.submission-rotate'](),
      };
    case 'suspend':
      return {
        title,
        message: I18n['com.affine.plugins.confirm.submission-suspend-effect'](),
        confirmLabel: I18n['com.affine.plugins.confirm.submission-suspend'](),
      };
    case 'revoke':
      return {
        title,
        message: I18n['com.affine.plugins.confirm.submission-stop'](),
        confirmLabel: I18n['com.affine.plugins.confirm.submission-revoke'](),
      };
  }
}

export function submissionFields(
  change: RecordSubmissionProposal,
  privateValue?: () => string | undefined
) {
  const item = 'draft' in change ? change.draft : change.before;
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
      id: 'before' in change ? change.before.endpoint : undefined,
    },
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: item.type,
    },
    {
      label: I18n['com.affine.plugins.confirm.submission-audience'](),
      value: audience,
      id: 'draft' in change ? change.draft.inviteEmail : undefined,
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
  if ('draft' in change) {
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
  if (privateValue)
    details.push({
      label: I18n['com.affine.plugins.confirm.submission-credential'](),
      value: I18n['com.affine.plugins.confirm.submission-save-credential'](),
      reveal: {
        label: I18n['com.affine.plugins.confirm.submission-reveal'](),
        read: privateValue,
      },
    });
  return details;
}
