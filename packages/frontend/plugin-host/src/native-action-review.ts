import { I18n } from '@affine/i18n';

import { currentLanguage } from './i18n';
import type { DecisionField } from './ui';

export type NativeActionProposal = {
  kind: 'native-action';
} & (
  | {
      action: 'tray' | 'shortcut' | 'deepLink' | 'run';
      command: { id: string; name: string };
      url?: string;
    }
  | { action: 'badge'; count: number }
  | { action: 'file'; name: string; size: number; mime: string }
);

export function nativeActionQuestion(change: NativeActionProposal) {
  const allow = I18n['com.affine.plugins.permission.allow']();
  switch (change.action) {
    case 'tray':
      return {
        title: I18n['com.affine.plugins.confirm.native-tray-title'](),
        message: I18n['com.affine.plugins.confirm.native-tray-detail'](),
        confirmLabel: allow,
      };
    case 'badge':
      return {
        title: I18n['com.affine.plugins.confirm.native-badge-title'](),
        message: I18n['com.affine.plugins.confirm.native-badge-detail'](),
        confirmLabel: allow,
      };
    case 'shortcut':
      return {
        title: I18n['com.affine.plugins.confirm.native-shortcut-title'](),
        message: I18n['com.affine.plugins.confirm.native-shortcut-detail'](),
        confirmLabel: allow,
      };
    case 'deepLink':
      return {
        title: I18n['com.affine.plugins.confirm.native-link-title'](),
        message: I18n['com.affine.plugins.confirm.native-link-detail'](),
        confirmLabel: allow,
      };
    case 'run':
      return {
        title: I18n['com.affine.plugins.confirm.native-run-title'](),
        message: I18n['com.affine.plugins.confirm.native-run-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.native-run'](),
      };
    case 'file':
      return {
        title: I18n['com.affine.plugins.confirm.native-file-title'](),
        message: I18n['com.affine.plugins.confirm.native-file-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.native-receive'](),
      };
  }
}

export function nativeActionFields(
  change: NativeActionProposal
): DecisionField[] {
  if (change.action === 'badge')
    return [
      {
        label: I18n['com.affine.plugins.confirm.native-badge-count'](),
        value: new Intl.NumberFormat(currentLanguage()).format(change.count),
      },
    ];
  if (change.action === 'file')
    return [
      {
        label: I18n['com.affine.plugins.confirm.native-file'](),
        value: change.name,
        id:
          change.mime +
          ' · ' +
          new Intl.NumberFormat(currentLanguage(), {
            style: 'unit',
            unit: 'byte',
          }).format(change.size),
      },
    ];
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.board-command'](),
      value: change.command.name,
      id: change.command.id,
    },
  ];
  if (change.url)
    fields.push({
      label: I18n['com.affine.plugins.confirm.native-link-url'](),
      value: change.url,
    });
  return fields;
}
