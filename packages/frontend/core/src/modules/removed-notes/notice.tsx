import { notify } from '@affine/component';
import { useI18n } from '@affine/i18n';
import { useLiveData, useService } from '@toeverything/infra';
import { useEffect, useState } from 'react';

import { RemovedNotesService } from './service';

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
