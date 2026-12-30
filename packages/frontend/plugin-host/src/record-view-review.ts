import { I18n } from '@affine/i18n';
import type { ViewDefinition } from '@affine/realtime/record-views';

import type { DecisionField } from './ui';

export type RecordViewProposal = {
  kind: 'record-view';
  id: string;
  type: string;
  before?: ViewDefinition;
  after?: ViewDefinition;
};

export function recordViewQuestion({ after }: RecordViewProposal) {
  return {
    title: I18n['com.affine.plugins.confirm.view-title'](),
    confirmLabel: after
      ? I18n['com.affine.plugins.confirm.view-add']()
      : I18n['com.affine.plugins.confirm.view-remove'](),
    message: after
      ? I18n['com.affine.plugins.confirm.view-effect']()
      : I18n['com.affine.plugins.confirm.view-delete'](),
  };
}

export function recordViewFields({
  id,
  type,
  before,
  after,
}: RecordViewProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: type,
      id,
    },
  ];
  function describe(label: string, value: ViewDefinition | undefined) {
    if (!value) return;
    const layout = value.layout;
    fields.push(
      {
        label,
        value:
          value.visibility === 'shared'
            ? I18n['com.affine.plugins.confirm.view-shared']()
            : I18n['com.affine.plugins.confirm.view-private'](),
      },
      {
        label: I18n['com.affine.plugins.confirm.view-name'](),
        value: value.name,
      },
      {
        label: I18n['com.affine.plugins.confirm.view-default'](),
        value: value.default
          ? I18n['com.affine.plugins.ai.yes']()
          : I18n['com.affine.plugins.ai.no'](),
      },
      {
        label: I18n['com.affine.plugins.confirm.view-layout'](),
        value:
          I18n[
            ('com.affine.plugins.confirm.view-' +
              layout) as `com.affine.plugins.confirm.view-${typeof layout}`
          ](),
      },
      {
        label: I18n['com.affine.plugins.confirm.view-columns'](),
        value: value.columns.join(', '),
      },
      {
        label: I18n['com.affine.plugins.confirm.view-query'](),
        value: JSON.stringify(value.query).replace(
          /[\p{Bidi_Control}\u007f-\u009f\u2028\u2029]/gu,
          char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
        ),
      }
    );
  }
  describe(I18n['com.affine.plugins.confirm.record-before'](), before);
  describe(I18n['com.affine.plugins.confirm.record-after'](), after);
  return fields;
}
