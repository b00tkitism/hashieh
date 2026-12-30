import { useI18n } from '@affine/i18n';
import { CloseIcon } from '@blocksuite/icons/rc';

import * as styles from './record-notices.css';

/** Phone alerts are immediately dismissible. The details remain in the
 * protected inbox. No additional full-screen modal covers the controls. */
export function RecordNoticeAlert({ onDismiss }: { onDismiss?: () => void }) {
  const t = useI18n();
  const heading = t['com.affine.plugins.record-notice.heading']();
  return (
    <button
      type="button"
      className={styles.mobileAlert}
      data-testid="record-notice-dismiss"
      aria-label={t['com.affine.plugins.close']() + ' · ' + heading}
      onClick={onDismiss}
    >
      <span className={styles.alertTitle}>{heading}</span>
      <CloseIcon width={18} height={18} aria-hidden="true" />
    </button>
  );
}
