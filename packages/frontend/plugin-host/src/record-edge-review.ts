import { I18n } from '@affine/i18n';
import {
  type EdgeChange,
  endKey,
  type Endpoint,
} from '@affine/realtime/record-edges';

import type { DecisionField } from './ui';

export type RecordEdgeProposal = {
  kind: 'record-edge';
  type: string;
  changes: EdgeChange[];
  cleanup?: number;
  missing: string[];
};

export function edgeQuestion({ changes, cleanup }: RecordEdgeProposal) {
  if (cleanup)
    return {
      title: I18n['com.affine.plugins.confirm.edge-prune-title'](),
      message: I18n['com.affine.plugins.confirm.edge-prune-effect'](),
      confirmLabel: I18n['com.affine.plugins.confirm.edge-prune'](),
    };
  return {
    title: I18n['com.affine.plugins.confirm.edge-title'](),
    message: I18n['com.affine.plugins.confirm.edge-effect'](),
    confirmLabel:
      changes[0].operation === 'link'
        ? I18n['com.affine.plugins.confirm.edge-link']()
        : I18n['com.affine.plugins.confirm.edge-unlink'](),
  };
}

export function edgeFields({
  type,
  changes,
  missing,
  cleanup,
}: RecordEdgeProposal) {
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.record-type'](),
      value: type,
    },
    {
      label: I18n['com.affine.plugins.confirm.edge-count'](),
      value: String(cleanup ?? changes.length),
    },
  ];
  const endpoint = (label: string, value: Endpoint) => {
    const text =
      value.kind === 'record'
        ? I18n['com.affine.plugins.confirm.edge-record']() + ' · ' + value.type
        : value.kind === 'note'
          ? I18n['com.affine.plugins.confirm.edge-note']()
          : missing.includes(endKey(value))
            ? I18n['com.affine.plugins.confirm.edge-missing']()
            : I18n['com.affine.plugins.confirm.edge-block']();
    fields.push({
      label,
      value: text,
      id: value.kind === 'record' ? value.id : value.docId,
    });
    if (value.kind === 'block')
      fields.push({
        label: I18n['com.affine.plugins.confirm.edge-block'](),
        value: value.blockId,
      });
  };
  for (const item of changes) {
    fields.push({
      label: I18n['com.affine.plugins.confirm.edge-name'](),
      value: item.value.key,
      ...(item.operation === 'unlink' ? { id: item.value.id } : {}),
    });
    endpoint(I18n['com.affine.plugins.confirm.edge-from'](), item.value.from);
    endpoint(I18n['com.affine.plugins.confirm.edge-to'](), item.value.to);
  }
  return fields;
}
