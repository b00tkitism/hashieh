import { I18n } from '@affine/i18n';
import type {
  ConnectionProfile,
  ConnectionResolution,
  ConnectionState,
  ConnectionStep,
} from '@affine/realtime/record-connection';

import { literal } from './record-bulk-review';
import type { DecisionField } from './ui';

export type RecordConnectionProposal =
  | {
      kind: 'record-connection';
      type: string;
      action: ConnectionStep['action'];
      before: ConnectionState | null;
      after: ConnectionProfile;
    }
  | {
      kind: 'record-connection';
      action: 'reconcile';
      type: string;
      decision: ConnectionResolution;
    };

export function connectionQuestion(input: RecordConnectionProposal) {
  const { action } = input;
  if (action === 'reconcile')
    return {
      title: I18n['com.affine.plugins.confirm.connection-resolve'](),
      message: input.decision.deletedLocally
        ? I18n['com.affine.plugins.confirm.connection-deleted']()
        : I18n['com.affine.plugins.confirm.connection-resolve-detail'](),
      confirmLabel:
        input.decision.accept === 'local'
          ? I18n['com.affine.plugins.confirm.connection-local']()
          : I18n['com.affine.plugins.confirm.connection-remote'](),
    };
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

const describeActions = () => {
  return {
    create: I18n['com.affine.plugins.confirm.delivery-create'](),
    update: I18n['com.affine.plugins.confirm.delivery-update'](),
    delete: I18n['com.affine.plugins.confirm.delivery-delete'](),
  };
};
function resolveFields(
  type: string,
  decision: ConnectionResolution
): DecisionField[] {
  return [
    {
      label: I18n['com.affine.plugins.confirm.connection-service'](),
      value: decision.service,
      id: decision.id,
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-account'](),
      value: decision.account,
    },
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: type,
      id: decision.record,
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-external'](),
      value: decision.externalId,
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-revision'](),
      value: String(decision.revision),
    },
    {
      label: I18n['com.affine.plugins.confirm.connection-pull'](),
      value: describeActions()[decision.change],
    },
    {
      label: I18n['com.affine.plugins.isolated.before'](),
      value: literal(decision.before),
    },
    {
      label: I18n['com.affine.plugins.isolated.after'](),
      value: decision.after
        ? literal(decision.after)
        : describeActions().delete,
    },
  ];
}

export function connectionFields(input: RecordConnectionProposal) {
  if (input.action === 'reconcile')
    return resolveFields(input.type, input.decision);
  const { action, type, before, after } = input;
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
  if (after.recordScope || prior?.recordScope)
    fields.push({
      label: I18n['com.affine.plugins.confirm.record-scope'](),
      value: text(
        after.recordScope ?? '—',
        prior ? (prior.recordScope ?? '—') : undefined
      ),
    });
  if (after.mapped || prior?.mapped)
    fields.push({
      label: I18n['com.affine.plugins.confirm.connection-protocol'](),
      value: text(
        after.mapped ? 'JSON' : '—',
        prior ? (prior.mapped ? 'JSON' : '—') : undefined
      ),
    });
  if (after.sync) {
    const labels = describeActions();
    const verbs = (items: NonNullable<ConnectionProfile['sync']>['send']) =>
      names(items.map(item => labels[item]));
    fields.push(
      {
        label: I18n['com.affine.plugins.confirm.connection-pull'](),
        value: text(
          verbs(after.sync.receive),
          prior?.sync ? verbs(prior.sync.receive) : undefined
        ),
      },
      {
        label: I18n['com.affine.plugins.confirm.connection-push'](),
        value: text(
          verbs(after.sync.send),
          prior?.sync ? verbs(prior.sync.send) : undefined
        ),
      }
    );
  }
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
