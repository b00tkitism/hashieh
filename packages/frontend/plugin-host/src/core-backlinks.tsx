import { I18n } from '@affine/i18n';
import { useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';

import {
  BacklinkPreviews,
  BacklinkSection,
  previewStyle,
} from '../../core/src/blocksuite/block-suite-editor/backlink-section';
import type { Backlink, BacklinkPage } from './backlinks';

type Props = {
  page: BacklinkPage | 'loading' | 'stale';
  open: (item: Backlink) => void;
  load: (after?: string) => void;
};

function View({ page, open, load }: Props) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (page !== 'loading')
      content.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [page]);
  const groups = new Map<string, Backlink[]>();
  if (typeof page !== 'string') {
    for (const item of page.items) {
      const rows = groups.get(item.docId) ?? [];
      rows.push(item);
      groups.set(item.docId, rows);
    }
  }
  const message =
    page === 'loading'
      ? I18n['com.affine.loading']()
      : page === 'stale'
        ? I18n['com.affine.plugins.backlinks.error']()
        : !page.complete
          ? I18n['com.affine.plugins.backlinks.indexing']()
          : !groups.size
            ? I18n['com.affine.plugins.backlinks.empty']()
            : '';
  return (
    <div
      ref={content}
      aria-busy={page === 'loading'}
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}
    >
      <div role="status">{message}</div>
      {Array.from(groups, ([id, rows]) => (
        <BacklinkSection
          key={id}
          title={
            <bdi style={{ textOverflow: 'ellipsis', overflow: 'hidden' }}>
              {rows[0].title || I18n.Untitled()}
            </bdi>
          }
          length={rows.length}
        >
          <BacklinkPreviews>
            {rows.map(item => (
              <button
                type="button"
                className={previewStyle}
                key={item.blockId}
                onClick={() => open(item)}
                style={{
                  textAlign: 'start',
                  cursor: 'pointer',
                  minHeight: 44,
                  overflowWrap: 'anywhere',
                }}
              >
                {I18n[`com.affine.plugins.backlinks.${item.kind}`]()}
                {item.preview && (
                  <>
                    {' '}
                    · <bdi>{item.preview}</bdi>
                  </>
                )}
              </button>
            ))}
          </BacklinkPreviews>
        </BacklinkSection>
      ))}
      {page !== 'loading' && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          <button
            type="button"
            style={{ minHeight: 44, paddingInline: 8 }}
            onClick={() => load()}
          >
            {I18n['com.affine.plugins.performance.refresh']()}
          </button>
          {typeof page !== 'string' && page.nextAfter && (
            <button
              type="button"
              style={{ minHeight: 44, paddingInline: 8 }}
              onClick={() => load(page.nextAfter)}
            >
              {I18n['com.affine.plugins.backlinks.next']()}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function backlinkViewer(element: HTMLElement) {
  const root = createRoot(element);
  return {
    render: (props: Props) => root.render(<View {...props} />),
    dispose: () => root.unmount(),
  };
}
