import { useI18n } from '@affine/i18n';
import { useEffect, useId } from 'react';

import { auditVisible } from './access-audit-store';
import { AccessAudit } from './access-audit-view';
import { AIControlSettings } from './ai-controls-view';
import { installControlStyle } from './control-style';
import { errorText } from './errors';
import type { Host } from './host';
import {
  type PermissionText,
  permissionText,
  permissionTexts,
  technicalName,
} from './permissions';
import type { Entry } from './plugin';
import { ScopeSettings } from './scoped-notes-settings';
import { notify } from './ui';

/** `allowed` is undefined where there is nothing to change. */
function Row({
  item: { permission, name, text, shown, details },
  state,
  allowed,
  onChange,
}: {
  item: PermissionText;
  state: string;
  allowed?: boolean;
  onChange: (allowed: boolean) => void;
}) {
  const t = useI18n();
  const id = useId();
  const more = [...details, ...technicalName(permission)];
  return (
    <div className="ext-grant" data-permission={permission}>
      <div>
        <b id={`${id}:name`} dir="auto">
          {name}
        </b>
        <div id={`${id}:text`}>
          <p>{text}</p>
          {shown.map(line => (
            <p dir="auto" key={line}>
              {line}
            </p>
          ))}
        </div>
        {more.length > 0 && (
          <details>
            <summary aria-label={t['com.affine.plugins.details']({ name })}>
              {t['com.affine.plugins.permission.details']()}
            </summary>
            {more.map(line => (
              <p dir="auto" key={line}>
                {line}
              </p>
            ))}
          </details>
        )}
      </div>{' '}
      {allowed === undefined ? (
        <span className="ext-grant-state">{state}</span>
      ) : (
        // Only the switch changes something, so reading cannot do it.
        <label className="ext-grant-switch">
          <input
            type="checkbox"
            role="switch"
            className="ext-check"
            aria-labelledby={`${id}:name`}
            aria-describedby={`${id}:text`}
            checked={allowed}
            onChange={() => onChange(!allowed)}
          />
        </label>
      )}
    </div>
  );
}

/**
 * What a plugin may do, in the words of the question at its installation. With
 * `editable`, what the user can allow or refuse later has a switch.
 */
export function PluginGrants({
  runtime,
  entry,
  editable = true,
}: {
  runtime: Host;
  entry: Entry;
  editable?: boolean;
}) {
  const t = useI18n();
  const id = useId();
  useEffect(installControlStyle, []);
  const { manifest } = entry;
  const grants = new Map(
    editable
      ? runtime.grants
          .list(entry)
          .map(({ permission, allowed }) => [permission as string, allowed])
      : []
  );
  const items = permissionTexts(manifest);
  const known = new Set<string>(items.map(({ permission }) => permission));
  // Servers and the like, which the user was asked about while it ran.
  const answered = [...grants.keys()]
    .filter(permission => !known.has(permission))
    .map(permission => ({
      ...permissionText(manifest, permission as PermissionText['permission']),
      asks: true,
    }));
  return (
    <div className="ext-grants" role="group" aria-labelledby={id}>
      <b id={id}>{t['com.affine.plugins.permissions']()}</b>
      {[...items, ...answered].some(({ asks }) => asks) && (
        <p>{t['com.affine.plugins.permissions.device']()}</p>
      )}
      {[...items, ...answered].map(item => (
        <Row
          key={item.permission}
          item={item}
          state={
            item.asks
              ? t['com.affine.plugins.permission.asks-first']()
              : t['com.affine.plugins.permission.always']()
          }
          allowed={grants.get(item.permission)}
          onChange={allowed => {
            try {
              runtime.grants.set(entry, [item.permission], allowed);
            } catch (error) {
              notify(errorText(error));
            }
          }}
        />
      ))}
      {manifest.capabilities.includes('notes.scoped') && !runtime.isShared && (
        <ScopeSettings entry={entry} />
      )}
      <AIControlSettings runtime={runtime} entry={entry} />
      {auditVisible(runtime, entry) && (
        <AccessAudit runtime={runtime} entry={entry} />
      )}
    </div>
  );
}
