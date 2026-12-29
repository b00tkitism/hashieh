import { useI18n } from '@affine/i18n';
import { useSyncExternalStore } from 'react';

import type { Entry } from './plugin';
import { activeScope } from './scoped-notes-model';

export function ScopeSettings({ entry }: { entry: Entry }) {
  const t = useI18n();
  const status = activeScope(entry);
  const grant = useSyncExternalStore(
    status.changed.subscribe,
    () => status.lease
  );
  if (!grant) return null;
  const expires = new Date(grant.expiresAt);
  return (
    <section data-active-note-scope="">
      <strong>{t['com.affine.plugins.scope.active']()}</strong>
      <p>{t[`com.affine.plugins.scope.${grant.scope}`]()}</p>
      {grant.source && grant.cross && (
        <p>
          {t['com.affine.plugins.scope.source']()} ·{' '}
          <bdi>{grant.source.label}</bdi> ·{' '}
          <bdi dir="ltr">{grant.source.id}</bdi>
        </p>
      )}
      <ul>
        {grant.actions.map(action => (
          <li key={action}>{t[`com.affine.plugins.scope.${action}`]()}</li>
        ))}
        {grant.cross?.copy && <li>{t['com.affine.plugins.scope.copy']()}</li>}
      </ul>
      <p>
        {t['com.affine.plugins.scope.expires']()} ·{' '}
        <time dateTime={expires.toISOString()}>{expires.toLocaleString()}</time>
      </p>
      <button
        type="button"
        style={{ minBlockSize: 44 }}
        onClick={event => {
          if (event.isTrusted && status.lease === grant) grant.end();
        }}
      >
        {t['com.affine.plugins.scope.revoke']()}
      </button>
    </section>
  );
}
