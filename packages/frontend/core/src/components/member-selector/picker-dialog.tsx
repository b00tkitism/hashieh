import { RowInput } from '@affine/component';
import { Button } from '@affine/component/ui/button';
import { Modal } from '@affine/component/ui/modal';
import type {
  DialogComponentProps,
  WORKSPACE_DIALOG_SCHEMA,
} from '@affine/core/modules/dialogs';
import { useI18n } from '@affine/i18n';
import { useEffect, useId, useRef, useState } from 'react';

import { MemberOptions } from './options';
import * as styles from './styles.css';

type Props = DialogComponentProps<WORKSPACE_DIALOG_SCHEMA['member-picker']>;
type Page = Awaited<ReturnType<Props['search']>>;

/** Independent of the inline selector's current query and selected tags. */
export function MemberPickerDialog({ search, requester, close }: Props) {
  const t = useI18n();
  const list = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<Page>();
  const [active, setActive] = useState(-1);
  const after = cursors.at(-1);
  const label = t['com.affine.plugins.people.search']();
  const rows = page?.items ?? [];

  useEffect(() => {
    const request = new AbortController();
    const timer = setTimeout(
      () => {
        search(query, after, request.signal).then(
          result => {
            if (!request.signal.aborted) setPage(result);
          },
          () => {
            // A failed request ends the picker. Its caller receives the cause.
            if (!request.signal.aborted) close(null);
          }
        );
      },
      query && !after ? 200 : 0
    );
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [search, query, after, close]);

  function changePage(next: string[]) {
    setPage(undefined);
    setCursors(next);
    setActive(-1);
    input.current?.focus();
  }
  function focus(index: number) {
    setActive(index);
    document
      .getElementById(list + '-' + index)
      ?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <Modal
      open
      onOpenChange={open => {
        if (!open) close(null);
      }}
      withoutCloseButton
      title={t['com.affine.plugins.people.title']()}
      width="min(460px, calc(100dvw - 24px))"
      contentOptions={{
        style: {
          display: 'flex',
          flexDirection: 'column',
          padding: 16,
          maxHeight: '90dvh',
        },
      }}
    >
      <div
        style={{
          fontSize: 13,
          overflowWrap: 'anywhere',
          maxHeight: '4em',
          overflow: 'auto',
        }}
      >
        <bdi>{requester.name}</bdi> · <bdi dir="ltr">{requester.id}</bdi>
      </div>
      <RowInput
        ref={input}
        className={styles.searchInput}
        style={{ minHeight: 44, flexGrow: 0, minWidth: 0, fontSize: 16 }}
        role="combobox"
        aria-label={label}
        aria-controls={list}
        aria-expanded
        aria-autocomplete="list"
        aria-activedescendant={rows[active] ? list + '-' + active : undefined}
        dir="auto"
        autoComplete="off"
        value={query}
        placeholder={label}
        maxLength={128}
        autoFocus
        onChange={value => {
          if (value === query) return;
          setQuery(value);
          changePage([]);
        }}
        onKeyDown={e => {
          if (!rows.length || e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            focus(
              e.key === 'ArrowDown'
                ? Math.min(rows.length - 1, active + 1)
                : active < 0
                  ? rows.length - 1
                  : Math.max(0, active - 1)
            );
          }
        }}
        onEnter={() => {
          if (rows[active]) close(rows[active]);
        }}
      />
      <div role="status" style={{ fontSize: 13, marginBlockEnd: 4 }}>
        {!page
          ? t['com.affine.plugins.people.loading']()
          : !rows.length
            ? t['com.affine.plugins.people.none']()
            : t['com.affine.plugins.people.results']({
                total: rows.length.toLocaleString(
                  document.documentElement.lang || navigator.language
                ),
              })}
      </div>
      <div
        id={list}
        role="listbox"
        aria-label={label}
        aria-busy={!page}
        style={{
          minHeight: 48,
          maxHeight: '50dvh',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
      >
        <MemberOptions
          items={rows}
          listId={list}
          focused={active}
          onFocus={setActive}
          onSelect={close}
        />
      </div>
      <div
        style={{
          display: 'flex',
          gap: 6,
          marginBlockStart: 12,
          flexWrap: 'wrap',
        }}
      >
        <Button
          style={{ minHeight: 44 }}
          disabled={!page || !after}
          onClick={() => changePage(cursors.slice(0, -1))}
        >
          {t['com.affine.plugins.people.previous']()}
        </Button>
        <Button
          style={{ minHeight: 44 }}
          disabled={!page?.nextAfter}
          onClick={() => {
            if (page?.nextAfter) changePage([...cursors, page.nextAfter]);
          }}
        >
          {t['com.affine.plugins.people.next']()}
        </Button>
        <Button
          style={{ minHeight: 44, marginInlineStart: 'auto' }}
          onClick={() => close(null)}
        >
          {t['com.affine.plugins.people.cancel']()}
        </Button>
      </div>
    </Modal>
  );
}
