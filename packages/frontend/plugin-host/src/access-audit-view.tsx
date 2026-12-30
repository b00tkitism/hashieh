import { useI18n } from '@affine/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';

import { accessHistory, type AccessItem } from './access-audit-store';
import type { Host } from './host';
import { permissionText } from './permissions';
import type { Entry } from './plugin';

type Props = { runtime: Host; entry: Entry };
const choices = ['all', 'grants', 'actions', 'network', 'problems'] as const;
type Filter = (typeof choices)[number];
const batch = 10;
const button = { minBlockSize: 40, overflowWrap: 'anywhere' } as const;
const actionNames = {
  append: 'scope.append',
  'copy-request': 'scope.copy-request',
  'record-access': 'permission.name.records-authorize',
  'storage-archive': 'permission.name.storage-export',
  'storage-restore': 'permission.name.storage-import',
  'record-archive': 'permission.name.records-export',
  'record-import-files': 'permission.name.records-files-write',
  'record-delivery': 'permission.name.records-connections',
  'record-follow': 'permission.name.records-notify',
  'record-job': 'permission.name.records-jobs',
  'record-approval': 'permission.name.records-approve',
  'record-connection': 'permission.name.records-connections',
  'record-sync': 'permission.name.records-sync',
  'record-migration': 'permission.name.records-manage',
  'record-bulk': 'permission.name.records-write',
  'record-discard': 'permission.name.records-drafts',
  'record-persist': 'confirm.record-persist-title',
  'record-remove': 'permission.name.records-delete',
  'record-view': 'confirm.view-title',
  'record-edge': 'confirm.edge-title',
  'record-submission': 'confirm.submission-title',
  'remember-directory': 'permission.name.files-directory',
  'ai-conversation': 'conversation-share',
  'native-action': 'permission.name.native-actions',
  'system-shortcut': 'permission.name.shortcuts-system',
  'readwise-import': 'permission.name.integrations-sync',
  'sync-retry': 'permission.name.sync-retry',
  'layout-close': 'confirm.layout-close',
  'native-export': 'permission.name.notes-export',
  'native-import': 'permission.name.notes-import',
  'inline-object': 'confirm.inline-save',
  'copy-selection': 'confirm.clipboard-action',
  'canvas-export': 'permission.name.canvas-export',
  'move-block': 'confirm.move-action',
  'native-embed': 'confirm.embed-save',
  'find-replace': 'confirm.find-change',
  'editor-preference': 'permission.name.appearance-manage',
  'template-defaults': 'permission.name.templates-manage',
  mention: 'confirm.mention-action',
  'restore-history': 'confirm.history-action',
  membership: 'permission.name.membership-manage',
  'invitation-link': 'permission.name.invites-manage',
  'document-grant': 'permission.name.grants-manage',
  'permanent-deletion': 'confirm.delete',
  publish: 'confirm.publish',
  'change-mode': 'confirm.change-mode',
  'copy-link': 'confirm.copy-link',
  'revoke-link': 'confirm.revoke-link',
  choose: 'workspace-choose',
  create: 'workspace-create',
  open: 'workspace-open',
  export: 'backup-export',
  import: 'backup-import',
  recover: 'backup-recover',
} as const satisfies Record<NonNullable<AccessItem['action']>, string>;

function matches(row: AccessItem, filter: Filter) {
  switch (filter) {
    case 'all':
      return true;
    case 'grants':
      return (
        row.kind === 'activation' ||
        row.kind === 'permission' ||
        (row.kind === 'note-access' && !row.action)
      );
    case 'actions':
      return (
        row.kind === 'workspace' ||
        row.kind === 'backup' ||
        (row.kind === 'note-access' && !!row.action) ||
        row.kind === 'review'
      );
    case 'network':
      return (
        row.kind === 'external' ||
        row.kind === 'signin' ||
        row.kind === 'socket' ||
        row.kind === 'fetch' ||
        !!row.hosts?.length
      );
    case 'problems':
      return (
        row.status === 'failed' ||
        row.status === 'refused' ||
        row.status === 'revoked'
      );
  }
}

function RecordView({ row, entry }: { row: AccessItem; entry: Entry }) {
  const t = useI18n();
  const date = new Date(row.at);
  return (
    <li
      data-access-kind={row.kind}
      data-access-status={row.status}
      style={{
        paddingBlock: 8,
        borderBlockStart: '1px solid var(--affine-border-color)',
        overflowWrap: 'anywhere',
      }}
    >
      <strong>
        {row.kind === 'note-access'
          ? t['com.affine.plugins.scope.status']()
          : t[`com.affine.plugins.audit.${row.kind}`]()}
      </strong>
      {' · '}
      {row.approved && row.status !== 'approved' && (
        <>
          {t['com.affine.plugins.audit.approved']()}
          {' · '}
        </>
      )}
      {t[`com.affine.plugins.audit.${row.status}`]()}
      {row.kind === 'note-access' &&
        !row.action &&
        (row.detail === 'current' ||
          row.detail === 'selected' ||
          row.detail === 'workspace' ||
          row.detail === 'folder' ||
          row.detail === 'collection') && (
          <div>{t[`com.affine.plugins.scope.${row.detail}`]()}</div>
        )}
      {row.action && (
        <div>
          {t[`com.affine.plugins.${actionNames[row.action]}`]()}
          {row.detail && (
            <>
              {' '}
              · <bdi dir="ltr">{row.detail}</bdi>
            </>
          )}
        </div>
      )}
      {row.permissions?.map((permission, index) => (
        <div key={index}>
          {permissionText(entry.manifest, permission).name} ·{' '}
          <bdi dir="ltr">{permission}</bdi>
        </div>
      ))}
      {row.hosts?.map((host, index) => (
        <div key={index}>
          {index > 0 && <>{t['com.affine.plugins.audit.redirect']()} · </>}
          <bdi dir="ltr">{host}</bdi>
        </div>
      ))}
      <small>
        <time dateTime={date.toISOString()}>{date.toLocaleString()}</time> ·{' '}
        <bdi dir="ltr">v{row.version}</bdi>
      </small>
    </li>
  );
}

type History = ReturnType<typeof accessHistory>;
type Snapshot = Awaited<ReturnType<History['read']>>;

function Panel({ runtime, entry }: Props) {
  const t = useI18n();
  const history = useMemo(
    () => accessHistory(runtime, entry),
    [runtime, entry]
  );
  const [snapshot, saved] = useState<Snapshot>();
  const [warning, warn] = useState<'changed' | 'error'>();
  const [limit, show] = useState(batch);
  const [busy, working] = useState(true);
  const [filter, select] = useState<Filter>('all');
  const [confirm, review] = useState(false);
  const [revision, reload] = useState(0);
  const clear = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef<(clear?: string | null) => void>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const { binding } = runtime;
    const { session, workspace } = binding;
    let generation = 0;
    const invalidate = () => {
      controller.abort();
      review(false);
      saved(undefined);
      warn('error');
      working(false);
    };
    const check = () => {
      if (!signal.aborted && !history.valid()) invalidate();
    };
    const perform = (expected?: string | null) => {
      check();
      if (signal.aborted || session.aborted) return;
      const task = ++generation;
      const active = () => task === generation && !signal.aborted;
      working(true);
      warn(undefined);
      review(false);
      show(batch);
      const run = async () => {
        if (expected !== undefined) {
          const removed = await history.clear(expected, signal);
          if (!active()) return;
          if (!removed) {
            warn('changed');
            working(false);
            return;
          }
        }
        const data = await history.read(signal);
        if (!active()) return;
        saved(data);
        if (data.incomplete) warn('error');
        working(false);
      };
      run().catch(() => {
        if (!active()) return;
        saved(undefined);
        warn('error');
        working(false);
      });
    };
    request.current = perform;
    const stop = runtime.updates.subscribe(check);
    const off = history.onClear(() => {
      if (signal.aborted) return;
      saved(undefined);
      perform();
    });
    session.addEventListener('abort', invalidate, { once: true });
    let account: (() => void) | undefined;
    try {
      const org = workspace && binding.organisation?.(workspace);
      if (org && !org.local && org.people.me()?.id)
        account = org.access.watchAccount(invalidate);
      if (session.aborted) invalidate();
      else perform();
    } catch {
      invalidate();
    }
    return () => {
      request.current = undefined;
      controller.abort();
      session.removeEventListener('abort', invalidate);
      stop();
      off();
      account?.();
    };
  }, [history, runtime, revision]);
  useEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);
  const items = history.valid() && snapshot ? snapshot.items : [];
  const rows = items.filter(row => matches(row, filter));
  return (
    <div aria-busy={busy} data-access-panel="">
      <p>{t['com.affine.plugins.audit.scope']()}</p>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 8,
          alignItems: 'center',
        }}
      >
        <select
          aria-label={t['com.affine.plugins.audit.filter']()}
          value={filter}
          style={{
            ...button,
            maxInlineSize: '100%',
            font: 'inherit',
            color: 'inherit',
            backgroundColor: 'var(--affine-background-primary-color)',
          }}
          onChange={event => {
            review(false);
            show(batch);
            select(event.currentTarget.value as Filter);
          }}
        >
          {choices.map(option => (
            <option key={option} value={option}>
              {t[`com.affine.plugins.audit.${option}`]()}
            </option>
          ))}
        </select>
        <button
          type="button"
          style={button}
          data-access-refresh=""
          aria-disabled={busy}
          onClick={() => {
            if (busy) return;
            if (warning === 'error') reload(value => value + 1);
            else request.current?.();
          }}
        >
          {t['com.affine.plugins.audit.refresh']()}
        </button>
        <button
          type="button"
          style={button}
          ref={clear}
          data-access-clear=""
          disabled={busy || confirm || !items.length || warning === 'changed'}
          onClick={event => {
            if (event.isTrusted) review(true);
          }}
        >
          {t['com.affine.plugins.audit.clear']()}
        </button>
      </div>
      {confirm && snapshot && (
        <div>
          <p>{t['com.affine.plugins.audit.confirm']()}</p>
          <button
            type="button"
            style={button}
            data-access-confirm=""
            onClick={event => {
              if (event.isTrusted && !busy)
                request.current?.(snapshot.revision);
            }}
          >
            {t['com.affine.plugins.audit.confirm-clear']()}
          </button>
          <button
            type="button"
            style={button}
            ref={cancel}
            data-access-cancel=""
            onClick={() => {
              review(false);
              queueMicrotask(() => clear.current?.focus());
            }}
          >
            {t.Cancel()}
          </button>
        </div>
      )}
      <div role="status">
        {warning
          ? t[`com.affine.plugins.audit.${warning}`]()
          : !busy && !rows.length
            ? t['com.affine.plugins.audit.empty']()
            : null}
      </div>
      {!!rows.length && (
        <ol style={{ listStyle: 'none', padding: 0, marginBlock: 8 }}>
          {rows.slice(0, limit).map(row => (
            <RecordView key={row.id} row={row} entry={entry} />
          ))}
        </ol>
      )}
      {rows.length > limit && (
        <button
          type="button"
          style={button}
          onClick={() => show(n => n + batch)}
        >
          {t['com.affine.plugins.audit.more']()}
        </button>
      )}
    </div>
  );
}

export function AccessAudit({ runtime, entry }: Props) {
  const t = useI18n();
  const [open, toggle] = useState(false);
  return (
    <details
      data-access-audit=""
      onToggle={event => toggle(event.currentTarget.open)}
    >
      <summary
        style={{
          ...button,
          cursor: 'pointer',
          paddingBlock: 10,
          fontWeight: 600,
        }}
      >
        {t['com.affine.plugins.audit.title']()}
      </summary>
      {open && (
        <Panel
          key={JSON.stringify([
            runtime.dataAccount,
            entry.installation,
            runtime.binding.workspaceRevision,
          ])}
          runtime={runtime}
          entry={entry}
        />
      )}
    </details>
  );
}
