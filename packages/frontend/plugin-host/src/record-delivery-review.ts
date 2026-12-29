import { I18n } from '@affine/i18n';
import type {
  Route,
  RouteChange,
  RouteDestination,
} from '@affine/realtime/record-delivery';

import { plainText } from './ai-schema';
import type { DecisionField } from './ui';

export type DeliveryProposal = (
  | { kind: 'record-delivery' }
  | { kind: 'record-follow' }
) & {
  ownerId: string;
  type: string;
  change: RouteChange;
  before?: Route;
  destination?: RouteDestination;
};
export function deliveryQuestion({ change }: DeliveryProposal) {
  const labels = {
    follow: I18n['com.affine.plugins.confirm.delivery-follow'](),
    send: I18n['com.affine.plugins.confirm.delivery-send'](),
    mute: I18n['com.affine.plugins.confirm.delivery-mute'](),
    remove: I18n['com.affine.plugins.confirm.delivery-remove'](),
  };
  return {
    title: I18n['com.affine.plugins.confirm.delivery-title'](),
    confirmLabel: labels[change.action],
    message:
      change.action === 'follow'
        ? I18n['com.affine.plugins.confirm.delivery-personal']()
        : change.action === 'send'
          ? I18n['com.affine.plugins.confirm.delivery-external']()
          : I18n['com.affine.plugins.confirm.delivery-stop'](),
  };
}
export function deliveryFields({
  ownerId,
  type,
  change,
  before,
  destination,
}: DeliveryProposal) {
  const rows: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.delivery-account'](),
      value: plainText(ownerId, 512),
    },
    {
      label: I18n['com.affine.plugins.confirm.delivery-route'](),
      value: type,
      id: change.id,
    },
  ];
  const add = (label: string, value: string, id?: string) =>
    rows.push({ label, value, id });
  const events = {
    create: I18n['com.affine.plugins.confirm.delivery-create'](),
    update: I18n['com.affine.plugins.confirm.delivery-update'](),
    delete: I18n['com.affine.plugins.confirm.delivery-delete'](),
    scheduled: I18n['com.affine.plugins.confirm.delivery-scheduled'](),
  };
  const channels = {
    inbox: I18n['com.affine.plugins.confirm.delivery-inbox'](),
    desktop: I18n['com.affine.plugins.confirm.delivery-desktop'](),
    mobile: I18n['com.affine.plugins.confirm.delivery-mobile'](),
    email: I18n['com.affine.plugins.confirm.delivery-email'](),
  };
  function show(title: string, spec: NonNullable<Route['settings']>) {
    if (spec.action === 'send') {
      add(
        title,
        I18n['com.affine.plugins.confirm.delivery-connection'](),
        spec.connection
      );
      add(
        I18n['com.affine.plugins.confirm.job-fields'](),
        spec.fields.join(', ')
      );
    } else {
      add(
        title,
        I18n['com.affine.plugins.confirm.delivery-records'](),
        spec.record ?? I18n['com.affine.plugins.confirm.delivery-all']()
      );
      add(
        I18n['com.affine.plugins.confirm.delivery-channels'](),
        spec.channels.map(name => channels[name]).join(' · ')
      );
    }
    add(
      I18n['com.affine.plugins.confirm.delivery-events'](),
      spec.actions.map(name => events[name]).join(' · ')
    );
  }
  if (before?.settings)
    show(I18n['com.affine.plugins.confirm.delivery-prior'](), before.settings);
  if (change.action === 'follow' || change.action === 'send')
    show(I18n['com.affine.plugins.confirm.delivery-revised'](), change);
  if (destination) {
    add(
      I18n['com.affine.plugins.confirm.connection-service'](),
      plainText(destination.service, 256)
    );
    add(
      I18n['com.affine.plugins.confirm.connection-account'](),
      plainText(destination.account, 512)
    );
    add(
      I18n['com.affine.plugins.confirm.connection-origin'](),
      destination.origin
    );
    add(
      I18n['com.affine.plugins.confirm.delivery-until'](),
      new Date(destination.expiresAt).toLocaleString(),
      new Date(destination.expiresAt).toISOString()
    );
  }
  return rows;
}
