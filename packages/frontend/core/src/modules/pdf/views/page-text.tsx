import { useI18n } from '@affine/i18n';
import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { take } from 'rxjs';

import type { PDF } from '../entities/pdf';
import type { PageSize, PDFTextRun } from '../renderer/types';
import * as styles from './styles.css';

function selectPage(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.key.toLowerCase() !== 'a' ||
    (!event.ctrlKey && !event.metaKey) ||
    event.target !== event.currentTarget ||
    event.altKey ||
    event.shiftKey
  )
    return;
  const layer = event.currentTarget;
  const selection = layer.ownerDocument.getSelection();
  if (!selection) return;
  event.preventDefault();
  event.stopPropagation();
  const range = layer.ownerDocument.createRange();
  range.selectNodeContents(layer);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** A transparent text layer over the bitmap. Native selection works with a
 * mouse, touch handles and Select All when this page has keyboard focus. */
export function PDFPageText({
  pdf,
  page,
  natural,
  size,
}: {
  pdf: PDF;
  page: number;
  natural: PageSize;
  size: PageSize;
}) {
  const t = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<PDFTextRun[]>();
  useEffect(() => {
    const subscription = pdf.renderer
      .ob$('text', { pageNum: page })
      .pipe(take(1))
      .subscribe({
        next: setLines,
        error: () => setLines([]),
      });
    return () => subscription.unsubscribe();
  }, [page, pdf]);

  useLayoutEffect(() => {
    const parent = ref.current;
    if (!parent || !lines) return;
    const elements = [...parent.querySelectorAll('span')];
    const widths = elements.map(element => element.offsetWidth);
    elements.forEach((element, index) => {
      if (widths[index])
        element.style.transform =
          'scaleX(' + lines[index].width / widths[index] + ')';
    });
  }, [lines]);

  if (!lines?.length) {
    return (
      <div hidden data-affine-pdf-text={lines ? 'unavailable' : 'loading'} />
    );
  }

  return (
    <div
      ref={ref}
      data-affine-pdf-text="ready"
      className={styles.pageText}
      tabIndex={0}
      role="document"
      aria-label={t['com.affine.plugins.pdf.page']() + ' ' + (page + 1)}
      onKeyDown={selectPage}
      style={{
        width: natural.width,
        height: natural.height,
        transform:
          'scale(' +
          size.width / natural.width +
          ',' +
          size.height / natural.height +
          ')',
      }}
    >
      {lines.map(({ text, x, y, height }, index) => (
        <span
          key={index}
          dir="auto"
          style={{
            left: x,
            top: y,
            fontSize: height,
            lineHeight: 1,
          }}
        >
          {text + (index + 1 === lines.length ? '' : '\n')}
        </span>
      ))}
    </div>
  );
}
