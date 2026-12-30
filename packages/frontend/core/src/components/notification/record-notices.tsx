import { RecordNoticeService } from '@affine/core/modules/notification';
import { i18nTime, useI18n } from '@affine/i18n';
import type { RecordNoticeDetails } from '@affine/realtime/record-notices';
import { useLiveData, useService } from '@toeverything/infra';
import { Fragment, type KeyboardEvent, useId, useLayoutEffect } from 'react';

import * as styles from './record-notices.css';

/** Dropdown menus ordinarily suppress Tab and roam only among menu items.
 * This inbox contains real buttons. Preserve native keyboard access to the
 * rest of the inbox, including when both kinds of activity are present. */
export function navigateRecordNotices(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey)
    return;
  const { key, currentTarget: menu } = event;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(key)) return;
  const group = menu.querySelector('[data-record-notices]');
  const active = menu.ownerDocument.activeElement;
  if (
    !group ||
    !active ||
    !menu.contains(active) ||
    active.closest('[data-radix-menu-content]') !== menu
  )
    return;
  if (key !== 'Tab' && active !== menu && !group.contains(active)) return;
  const scope = key === 'Tab' ? menu : group;
  const controls = Array.from(
    scope.querySelectorAll<HTMLElement>(
      'button:not(:disabled),a[href],[tabindex="0"]'
    )
  ).filter(
    element =>
      element.tabIndex >= 0 &&
      element.getClientRects().length &&
      !element.closest('[hidden],[inert],[aria-hidden=true]')
  );
  if (!controls.length) return;
  const i = controls.findIndex(control => control === active);
  const reverse = key === 'ArrowUp' || (key === 'Tab' && event.shiftKey);
  let next =
    i < 0
      ? reverse
        ? controls.length - 1
        : 0
      : (i + (reverse ? -1 : 1) + controls.length) % controls.length;
  if (key === 'Home') next = 0;
  if (key === 'End') next = controls.length - 1;
  event.preventDefault();
  controls[next].focus();
}

function Details({ record }: { record: RecordNoticeDetails }) {
  const t = useI18n();
  return (
    <dl className={styles.detail}>
      <dt>{t['com.affine.plugins.record-notice.record']()}</dt>
      <dd className={styles.value}>
        <bdi>{record.extensionId}</bdi> · <bdi>{record.type}</bdi>
        <br />
        <bdi>{record.id}</bdi>
      </dd>
      {Object.entries(record.values ?? {}).map(([field, value]) => (
        <Fragment key={field}>
          <dt>
            <bdi>{field}</bdi>
          </dt>
          <dd className={styles.value}>
            <bdi>{Array.isArray(value) ? value.join(', ') : String(value)}</bdi>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** All previews are host strings. Only an explicit open reads the row. */
export function RecordNotices() {
  const t = useI18n();
  const service = useService(RecordNoticeService);
  const page = useLiveData(service.page$);
  const detail = useLiveData(service.detail$);
  const writing = useLiveData(service.writing$);
  const error = useLiveData(service.error$);
  const panel = useId();
  useLayoutEffect(() => {
    service.reload().catch(() => {});
    return () => service.close();
  }, [service]);
  if (!page.items.length && !error) return null;
  const heading = t['com.affine.plugins.record-notice.heading']();
  return (
    <section
      aria-label={heading}
      data-record-notices=""
      data-testid="record-notices"
      className={styles.section}
    >
      <h3 className={styles.heading}>
        {heading} · {page.unread}
      </h3>
      {error && (
        <div role="status">
          {t['com.affine.plugins.record-notice.unavailable']()}{' '}
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              service.reload().catch(() => {});
            }}
          >
            {t['Retry']()}
          </button>
        </div>
      )}
      {page.items.map(({ id, at, read }) => {
        const active = detail?.id === id;
        const date = new Date(at).toISOString();
        return (
          <article className={styles.row} key={id} data-testid="record-notice">
            <time className={styles.time} dateTime={date}>
              {i18nTime(date, { relative: true })}
            </time>
            <div className={styles.actions}>
              <button
                type="button"
                data-testid="record-notice-open"
                className={styles.button}
                aria-expanded={active}
                aria-controls={active ? panel : undefined}
                data-unread={!read}
                onClick={() => {
                  if (active) service.close();
                  else service.open(id).catch(() => {});
                }}
              >
                {active
                  ? t['com.affine.plugins.record-notice.close']()
                  : t['com.affine.plugins.record-notice.open']()}
              </button>
              <button
                type="button"
                data-testid="record-notice-mark"
                className={styles.button}
                disabled={!!writing}
                onClick={() => {
                  service.mark(id, !read).catch(() => {});
                }}
              >
                {read
                  ? t['com.affine.plugins.record-notice.unread']()
                  : t['com.affine.plugins.record-notice.read']()}
              </button>
            </div>
            {active && (
              <div
                id={panel}
                data-testid="record-notice-detail"
                aria-busy={!detail.data && !detail.error}
              >
                {detail.data ? (
                  <Details record={detail.data} />
                ) : detail.error ? (
                  <div role="status">
                    {t['com.affine.plugins.record-notice.unavailable']()}
                  </div>
                ) : (
                  '…'
                )}
              </div>
            )}
          </article>
        );
      })}
      <div className={styles.actions}>
        {page.older && (
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              service.reload().catch(() => {});
            }}
          >
            {t['com.affine.backButton']()}
          </button>
        )}
        {page.next && (
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              service.reload(page.next).catch(() => {});
            }}
          >
            {t['com.affine.plugins.record-notice.more']()}
          </button>
        )}
      </div>
    </section>
  );
}
