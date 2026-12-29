import { I18n } from '@affine/i18n';

import { plainText } from './ai-schema';
import { currentLanguage } from './i18n';
import type { Format, TransferPlan, Warning } from './native-transfer-types';
import type { DecisionField } from './ui';

type Page = { id: string; title: string };

export type TransferProposal = TransferPlan &
  (
    | { kind: 'native-export'; doc: Page; format: Format }
    | { kind: 'native-import'; pages: Page[] }
  );

export function transferQuestion(change: TransferProposal) {
  if (change.kind === 'native-import')
    return {
      title: I18n['com.affine.plugins.confirm.transfer-import-title'](),
      confirmLabel: I18n['com.affine.plugins.confirm.transfer-import-action'](),
      message: I18n['com.affine.plugins.confirm.transfer-import-message'](),
    };
  if (change.format === 'print')
    return {
      title: I18n['com.affine.plugins.confirm.transfer-print-title'](),
      confirmLabel: I18n['com.affine.plugins.confirm.transfer-print-action'](),
      message: I18n['com.affine.plugins.confirm.transfer-print-message'](),
    };
  return {
    title: I18n['com.affine.plugins.confirm.transfer-export-title'](),
    confirmLabel: I18n['com.affine.plugins.confirm.transfer-export-action'](),
    message: I18n['com.affine.plugins.confirm.transfer-export-message'](),
  };
}

export function transferFields(change: TransferProposal): DecisionField[] {
  const count = new Intl.NumberFormat(currentLanguage());
  const warnings: Record<Warning, () => string> = {
    'visual-layout': I18n['com.affine.plugins.confirm.transfer-visual'],
    'rasterized-pdf': I18n['com.affine.plugins.confirm.transfer-raster'],
    'page-archive': I18n['com.affine.plugins.confirm.transfer-archive'],
    'extension-records': I18n['com.affine.plugins.confirm.transfer-records'],
    'workspace-data-skipped':
      I18n['com.affine.plugins.confirm.transfer-workspace'],
  };
  const labels: Record<Format, string> = {
    print: I18n['com.affine.export.print'](),
    archive: 'AFFiNE .bs.zip',
    png: 'PNG',
    pdf: 'PDF',
  };
  const fields: DecisionField[] = [];
  if (change.kind === 'native-export')
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-format'](),
      value: labels[change.format],
    });
  if (change.name)
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-file'](),
      value: plainText(change.name, 256),
    });
  if (change.kind === 'native-import')
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-count'](),
      value: count.format(change.pages.length),
    });
  for (const page of change.kind === 'native-import'
    ? change.pages
    : [change.doc])
    fields.push({
      label: I18n['com.affine.plugins.confirm.doc'](),
      value: plainText(page.title, 180) || '—',
      id: plainText(page.id, page.id.length + 1),
    });
  if (change.files)
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-assets'](),
      value: count.format(change.files),
    });
  for (const warning of change.warnings)
    fields.push({
      label: I18n['com.affine.plugins.confirm.transfer-warnings'](),
      value: warnings[warning](),
    });
  return fields;
}
