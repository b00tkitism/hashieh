import { notify } from '@affine/component';
import { useI18n } from '@affine/i18n';
import { useLiveData, useService } from '@toeverything/infra';
import { useEffect, useState } from 'react';

import { RemovedNotesService } from './service';
import { UnstoredNotesService } from './unstored';

/**
 * In WebKit, a page that was left can block the database until the browser
 * quits (WebKit bug 324094). `isSafari` is also true for Firefox on a Mac.
 */
const mayNeedRestart = () =>
  (BUILD_CONFIG.isWeb || BUILD_CONFIG.isMobileWeb) &&
  ((environment.isSafari && !environment.isFireFox) || environment.isIOS);

/** Goes away by itself once everything is stored. */
export const UnstoredNotesNotice = () => {
  const t = useI18n();
  const unstored = useLiveData(useService(UnstoredNotesService).unstored$);

  useEffect(() => {
    if (!unstored) return;
    const id = notify.warning(
      {
        title: t['com.affine.unstored-notes.title'](),
        message: [
          t['com.affine.unstored-notes.message'](),
          ...(mayNeedRestart()
            ? [t['com.affine.unstored-notes.restart']()]
            : []),
        ].join(' '),
      },
      { duration: Infinity }
    );
    return () => {
      notify.dismiss(id);
    };
  }, [unstored, t]);

  return null;
};

/** Stays until one of the open tabs has an answer. */
export const RemovedNotesNotice = () => {
  const t = useI18n();
  const service = useService(RemovedNotesService);
  const state = useLiveData(service.state$);
  const [closed, setClosed] = useState(0);
  const canKeep = state === 'asking';
  const isOpen = canKeep || state === 'reload';

  useEffect(() => {
    if (!isOpen) return;
    const action = (key: 'keep' | 'reload') => ({
      key: `removed-notes-${key}`,
      label: t[`com.affine.removed-notes.${key}`](),
      onClick: () => service.answer(key),
      autoClose: false,
    });
    const id = notify.warning(
      {
        title: t['com.affine.removed-notes.title'](),
        message: t['com.affine.removed-notes.message'](),
        actions: [action('reload'), ...(canKeep ? [action('keep')] : [])],
        // Nothing is stored before the answer, so closing it is none.
        onDismiss: () => setClosed(count => count + 1),
      },
      { duration: Infinity, dismissible: false }
    );
    return () => {
      notify.dismiss(id);
    };
  }, [canKeep, closed, isOpen, service, t]);

  return null;
};
