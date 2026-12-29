import { I18n } from '@affine/i18n';
import type {
  ConnectionProfile,
  ConnectionState,
  ConnectionStep,
} from '@affine/realtime/record-connection';

import type { DecisionField } from './ui';

export type RecordConnectionProposal = {
  kind: 'record-connection';
  type: string;
  action: ConnectionStep['action'];
  before: ConnectionState | null;
  after: ConnectionProfile;
};

export function connectionQuestion({ action }: RecordConnectionProposal) {
  return {
    title: I18n['com.affine.plugins.confirm.connection-title'](),
    message:
      action === 'revoke'
        ? I18n['com.affine.plugins.confirm.connection-stop']()
        : I18n['com.affine.plugins.confirm.connection-detail'](),
    confirmLabel:
      action === 'link'
        ? I18n['com.affine.plugins.confirm.connection-link']()
        : action === 'renew'
          ? I18n['com.affine.plugins.confirm.connection-renew']()
          : I18n['com.affine.plugins.confirm.connection-revoke'](),
  };
}

export function connectionFields({
  action,
  type,
  before,
  after,
}: RecordConnectionProposal) {
  const prior = action === 'renew' ? before : null;
  const text = (value: string, was?: string) =>
    was && was !== value ? was + ' → ' + value : value;
  const date = (time: number) => new Date(time).toLocaleString();
  const names = (keys: string[]) => keys.join(', ') || '—';
  const fields: DecisionField[] = [
    { label: I18n['com.affine.plugins.confirm.record-type'](), value: type },
    {
      label: I18n['com.affine.plugins.confirm.connection-service'](),
      value: after.service,
      id: after.id,
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-account'](),
      value: after.account,
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-in'](),
      value: text(
        names(after.receive),
        prior ? names(prior.receive) : undefined
      ),
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-out'](),
      value: text(names(after.send), prior ? names(prior.send) : undefined),
    },
  ];
  if (after.origin || prior?.origin)
    fields.push({
      label: I18n['com.affine.plugins.confirm.connection-origin'](),
      value: text(
        after.origin ?? '—',
        prior ? (prior.origin ?? '—') : undefined
      ),
    });
  if (action !== 'revoke' && (after.receive.length || before?.receive.length))
    fields.push({
      label: I18n['com.affine.plugins.confirm.connection-next'](),
      value: String(before?.next ?? 1),
    });
  fields.push({
    label: I18n['com.affine.plugins.confirm.approval-deadline'](),
    value: text(
      date(after.expiresAt),
      prior ? date(prior.expiresAt) : undefined
    ),
  });
  return fields;
}
