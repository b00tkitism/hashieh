import { useI18n } from '@affine/i18n';

import type { Host } from './host';
import type { Manifest } from './manifest';

/** An incompatible extension cannot run even a fallback renderer. Its host
 * still explains what the client can show and how to get editing back. */
export function FeatureRequirements({
  runtime,
  manifest,
  open,
  alternate,
}: {
  runtime: Host;
  manifest: Manifest;
  open?: boolean;
  alternate?: boolean;
}) {
  const t = useI18n();
  const { missing, supported, recovery } =
    runtime.clientCompatibility(manifest);
  if (supported) {
    if (!open || !manifest.requiredFeatures) return null;
    return (
      <p className="ext-note" data-required-features="">
        {t['com.affine.plugins.compatibility.required']()} ·{' '}
        <bdi dir="ltr">{manifest.requiredFeatures.join(', ')}</bdi>
      </p>
    );
  }
  const steps =
    recovery === 'switch-platform'
      ? t['com.affine.plugins.compatibility.platform']()
      : recovery === 'check-runtime'
        ? t['com.affine.plugins.compatibility.runtime']()
        : t['com.affine.plugins.compatibility.update']();
  if (alternate) return <span> {steps}</span>;
  return (
    <div
      className="ext-note"
      data-compatibility-fallback={recovery}
      role="note"
    >
      <strong>{t['com.affine.plugins.compatibility.title']()}</strong>
      {missing.length > 0 && (
        <p>
          {t['com.affine.plugins.compatibility.missing']()} ·{' '}
          <bdi dir="ltr">{missing.join(', ')}</bdi>
        </p>
      )}
      <p>{t['com.affine.plugins.compatibility.content']()}</p>
      <p>{steps}</p>
    </div>
  );
}
