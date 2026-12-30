import { useI18n } from '@affine/i18n';
import { useLayoutEffect, useState, useSyncExternalStore } from 'react';

import { PluginError } from './errors';
import type { ResultSource } from './global-search';
import type { ResultPage } from './global-search-page';
import { host, usePluginRevision } from './runtime';

const empty = () => () => {};
const zero = () => 0;
const css = `
.ext-search-results {
  --line:var(--affine-v2-layer-insideBorder-border,#8884);
  --muted:var(--affine-v2-text-secondary,#777);
  --active:var(--affine-v2-button-primary,#1e96eb);
  max-height:min(28dvh,240px); overflow:auto; overscroll-behavior:contain;
  padding-inline:16px; border-block-end:1px solid var(--line); text-align:start;
  font:400 14px/1.5 var(--affine-font-family,system-ui);
  color:var(--affine-v2-text-primary,CanvasText); overflow-wrap:anywhere;
}
.ext-search-results header,.ext-search-results footer,.ext-search-results article,.ext-search-results label,
.ext-search-results .ext-result-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px }
.ext-search-results header,.ext-search-results article,.ext-search-results footer {
  justify-content:space-between; padding-block:6px;
}
.ext-search-results header { font-size:13px }
.ext-search-results strong {font-weight:600}
.ext-search-results article { border-top:1px solid var(--line) }
.ext-search-results small {display:block; color:var(--muted); font-size:12px}
.ext-search-results .ext-result-body {flex:1 1 190px; min-width:0; user-select:text}
.ext-search-results .ext-result-preview { color:var(--muted); font-size:13px; white-space:pre-wrap }
.ext-search-results button,.ext-search-results select {
  max-width:100%; min-height:32px; border:1px solid var(--line);
  padding:4px 10px; background:var(--affine-v2-dialog-background-primary,Canvas);
  color:inherit; border-radius:8px; cursor:pointer; font:inherit; text-align:start;
}
.ext-search-results header label {max-width:100%}
.ext-search-results button:hover:not(:disabled) {background:var(--affine-v2-layer-background-hoverOverlay,#8882)}
.ext-search-results button:disabled {opacity:.68; cursor:default}
.ext-search-results :is(select,button):focus-visible {outline:2px solid var(--active); outline-offset:1px}
.ext-search-results [role=status] {padding-block:6px; color:var(--muted)}
.ext-search-results [role=status]:empty {padding:0}
.ext-search-results[data-mobile] {max-height:42dvh; margin-block-end:12px}
.ext-search-results[data-mobile] :is(button,select) {min-height:44px}
`;

type Props = { workspace: string; query: string; mobile?: boolean };
type Status =
  | 'failed'
  | 'changed'
  | 'offline'
  | 'loading'
  | 'acting'
  | 'done'
  | 'error';
const failure = (reason: unknown, fallback: Status = 'failed'): Status =>
  reason instanceof PluginError
    ? reason.code === 'offline'
      ? 'offline'
      : reason.code === 'stale'
        ? 'changed'
        : fallback
    : fallback;

function Results({
  source,
  workspace,
  query,
}: Props & { source: ResultSource }) {
  const t = useI18n();
  const labels = {
    loading: t['com.affine.plugins.global-search.loading'](),
    failed: t['com.affine.plugins.global-search.failed'](),
    offline: t['com.affine.plugins.global-search.offline'](),
    changed: t['com.affine.plugins.global-search.changed'](),
    error: t['com.affine.plugins.global-search.error'](),
    acting: t['com.affine.plugins.global-search.acting'](),
    done: t['com.affine.plugins.global-search.done'](),
  };
  const [filter, setFilter] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [refetch, reload] = useState(0);
  const [page, show] = useState<ResultPage>();
  const [status, message] = useState<Status | undefined>('loading');

  useLayoutEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    let active: ResultPage | undefined;
    function failed(reason: unknown) {
      if (signal.aborted) return;
      show(undefined);
      message(failure(reason));
    }
    const expire = () => failed(active?.signal.reason);
    show(undefined);
    message('loading');
    const timer = setTimeout(() => {
      source
        .load(workspace, {
          query,
          ...(filter ? { filter } : {}),
          ...(pages.length ? { cursor: pages.at(-1) } : {}),
          signal,
        })
        .then(result => {
          if (signal.aborted) {
            result.dispose();
            return;
          }
          active = result;
          if (result.signal.aborted) {
            expire();
            return;
          }
          result.signal.addEventListener('abort', expire, { once: true });
          show(result);
          message(undefined);
        })
        .catch(failed);
    }, 180);
    return () => {
      clearTimeout(timer);
      active?.signal.removeEventListener('abort', expire);
      request.abort();
      active?.dispose();
    };
  }, [filter, pages, query, refetch, source, workspace]);
  const choose = (row: string, action: string) => {
    if (!page || page.signal.aborted || status) return;
    message('acting');
    page
      .run(row, action)
      .then(() => {
        if (!page.signal.aborted) message('done');
      })
      .catch(err => {
        if (!page.signal.aborted) {
          // Stop the hidden page's access watches before showing Retry.
          page.dispose();
          message(failure(err, 'error'));
          show(undefined);
        }
      });
  };
  const next = page?.nextCursor;
  const more = !!next && pages.length < 99 && !pages.includes(next);
  return (
    <section aria-label={source.label}>
      <header>
        <div>
          <strong>
            <bdi>{source.label}</bdi>
          </strong>
          <small>
            <bdi dir="ltr">{source.extension}</bdi>
          </small>
        </div>
        {source.filters.length ? (
          <label>
            {t['com.affine.plugins.global-search.filter']()}
            <select
              value={filter}
              disabled={status === 'acting'}
              onChange={event => {
                setFilter(event.target.value);
                setPages([]);
              }}
            >
              <option value="">
                {t['com.affine.plugins.global-search.all']()}
              </option>
              {source.filters.map(choice => (
                <option key={choice.id} value={choice.id} dir="auto">
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </header>
      <div role="status">
        {status
          ? labels[status]
          : page && !page.items.length
            ? t['com.affine.plugins.global-search.empty']()
            : null}
      </div>
      {page?.items.map(row => (
        <article key={row.id} aria-label={row.title}>
          <div className="ext-result-body">
            <bdi>{row.title}</bdi>
            {row.preview ? (
              <div className="ext-result-preview" dir="auto">
                {row.preview}
              </div>
            ) : null}
          </div>
          {row.actions.length ? (
            <div className="ext-result-actions">
              {row.actions.map(action => (
                <button
                  type="button"
                  disabled={!!status}
                  key={action.id}
                  onClick={() => choose(row.id, action.id)}
                >
                  <bdi>{action.label}</bdi>
                </button>
              ))}
            </div>
          ) : null}
        </article>
      ))}
      {status === 'loading' || status === 'acting' ? null : status ? (
        <footer>
          <button
            type="button"
            onClick={() => {
              setPages([]);
              reload(n => n + 1);
            }}
          >
            {status === 'done'
              ? t['com.affine.plugins.global-search.refresh']()
              : t['com.affine.plugins.global-search.retry']()}
          </button>
        </footer>
      ) : more || pages.length ? (
        <footer>
          {pages.length ? (
            <button type="button" onClick={() => setPages(p => p.slice(0, -1))}>
              {t['com.affine.plugins.global-search.back']()}
            </button>
          ) : null}
          {more ? (
            <button type="button" onClick={() => setPages([...pages, next])}>
              {t['com.affine.plugins.global-search.more']()}
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}

/** Used only in explicit global-search views. The same palette renders
 * private pickers, whose queries must never reach registered providers. */
export function PluginSearchResults({ workspace, query, mobile }: Props) {
  const t = useI18n();
  usePluginRevision();
  const registry = host?.globalSearch;
  useSyncExternalStore(
    registry?.watch ?? empty,
    registry?.version ?? zero,
    zero
  );
  if (!registry || !host || !query.trim() || query.length > 1024) return null;
  const sources = registry.sources(workspace);
  if (!sources.length) return null;
  const key = JSON.stringify([
    workspace,
    host.binding.workspaceRevision,
    host.dataAccount,
    query,
  ]);
  return (
    <section
      aria-label={t['com.affine.plugins.global-search.heading']()}
      className="ext-search-results"
      data-mobile={mobile || undefined}
      onKeyDown={event => {
        if (!['Escape', 'Tab'].includes(event.key)) event.stopPropagation();
      }}
    >
      <style>{css}</style>
      {sources.map(source => (
        <Results
          key={key + source.key + source.generation}
          query={query}
          workspace={workspace}
          source={source}
        />
      ))}
    </section>
  );
}
