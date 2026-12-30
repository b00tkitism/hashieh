import { I18n } from '@affine/i18n';

import type { IsolatedValue } from './isolated-contract';
import type { IsolatedPrincipal } from './isolated-package';
import { Lifetime } from './lifetime';
import { type DecisionField, ui } from './ui';

export type IsolatedReview = {
  owner: IsolatedPrincipal;
  name: string;
  command: { id: string; title: string };
  output: IsolatedValue;
  write?: { key: string; previous: IsolatedValue | null; value: IsolatedValue };
  signal: AbortSignal;
};

export async function showIsolatedReview({
  owner,
  name,
  command,
  output,
  write,
  signal,
}: IsolatedReview) {
  const lifetime = new Lifetime();
  try {
    const fields: DecisionField[] = [
      {
        label: I18n['com.affine.plugins.confirm.plugin'](),
        value: name,
        id: owner.extensionId + ' · ' + owner.version,
      },
      {
        label: I18n['com.affine.plugins.isolated.title'](),
        value: command.title,
        id: command.id,
      },
      {
        label: I18n['com.affine.plugins.isolated.output'](),
        value: String(output),
      },
    ];
    if (write)
      fields.push(
        { label: I18n['com.affine.plugins.isolated.key'](), value: write.key },
        {
          label: I18n['com.affine.plugins.isolated.before'](),
          value: JSON.stringify(write.previous),
        },
        {
          label: I18n['com.affine.plugins.isolated.after'](),
          value: JSON.stringify(write.value),
        }
      );
    fields.push({
      label: I18n['com.affine.plugins.isolated.digest'](),
      value: owner.packageDigest,
    });
    return await ui(lifetime, undefined, undefined, undefined, fields).confirm({
      title: I18n['com.affine.plugins.isolated.title'](),
      message: write
        ? I18n['com.affine.plugins.isolated.storage']()
        : I18n['com.affine.plugins.isolated.description'](),
      confirmLabel: write
        ? I18n['com.affine.plugins.isolated.save']()
        : I18n['com.affine.plugins.isolated.close'](),
      signal,
    });
  } finally {
    lifetime.dispose();
  }
}
