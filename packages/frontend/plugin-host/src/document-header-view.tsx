import { useI18n } from '@affine/i18n';
import { useId, useLayoutEffect, useRef, useState } from 'react';

import { observeDocumentHeader } from './document-header';
import type { HeaderItem } from './document-header-provider';
import { Glyph } from './glyph';
import { host, usePluginRevision } from './runtime';
import { notify } from './ui';

const css = `
.ext-doc-header {
  -webkit-app-region: no-drag;
  display:flex;
  align-items:center;
  gap:4px;
  min-inline-size:0;
  max-inline-size:min(34cqi,350px);
  font:500 13px/1.35 var(--affine-font-family,system-ui);
  color:var(--affine-v2-text-primary,CanvasText);
  text-align:start;
}
.ext-doc-header .ext-doc-reader {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.ext-doc-header .ext-doc-line {
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  min-inline-size:0;
  gap:6px;
}
.ext-doc-header button {
  display:inline-flex;
  position:relative;
  align-items:center;
  justify-content:center;
  color:inherit;
  font:inherit;
  min-inline-size:22px;
  min-block-size:30px;
  padding:4px 7px;
  border-radius:7px;
  border:1px solid transparent;
  background:transparent;
  cursor:pointer;
  touch-action:manipulation;
}
.ext-doc-header button[data-header-control] {
  border-color:var(--affine-v2-layer-insideBorder-border,#8886);
}
.ext-doc-header button[aria-pressed=true] {
  border-color:var(--affine-primary-color,#5783dc);
  background:color-mix(in srgb,var(--affine-primary-color,#5783dc) 15%,transparent);
}
.ext-doc-header button:hover:enabled { background:var(--affine-hover-color,#8883) }
.ext-doc-header button:focus-visible { outline:2px solid var(--affine-primary-color,#5783dc);outline-offset:1px }
.ext-doc-header button:is(:disabled,[aria-disabled=true]) { opacity:.55;cursor:default }
.ext-doc-header button[data-header-open] { flex:none;padding:4px }
.ext-doc-header[data-compact=true] button[data-header-open] { inline-size:40px;block-size:40px }
.ext-doc-header .ext-doc-status {display:inline-flex;align-items:center;gap:6px;min-inline-size:0}
.ext-doc-header .ext-doc-dot {flex:none;inline-size:8px;block-size:8px;border-radius:50%;background:currentColor}
.ext-doc-header .ext-doc-dot[data-tone=positive]{background:var(--affine-v2-status-success,#2f8f5b)}
.ext-doc-header .ext-doc-dot[data-tone=warning]{background:var(--affine-v2-status-warning,#b26a00)}
.ext-doc-header .ext-doc-dot[data-tone=critical]{background:var(--affine-v2-status-error,#c64a4a)}
.ext-doc-header button .ext-doc-dot {position:absolute;inset-block-start:5px;inset-inline-end:3px}
.ext-doc-header > :is(nav,button,.ext-doc-status) bdi {max-inline-size:11ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ext-doc-header nav {min-inline-size:0}
.ext-doc-header nav button {text-decoration:underline;text-underline-offset:3px;max-inline-size:100%}
.ext-doc-header dialog {
  width:min(430px,calc(100vw - 32px));
  max-height:80dvh;
  margin:auto;
  padding:16px;
  border:1px solid var(--affine-v2-layer-insideBorder-border,#8886);
  border-radius:16px;
  background:var(--affine-v2-layer-background-primary,Canvas);
  color:inherit;
  font:400 15px/1.5 var(--affine-font-family,system-ui);
  text-align:start;
  white-space:normal;
  overflow:auto;
  overflow-wrap:anywhere;
  box-shadow:0 12px 40px #0002;
}
.ext-doc-header dialog::backdrop {background:#12161c66}
.ext-doc-header dialog button {min-inline-size:44px;min-block-size:44px;max-inline-size:100%;text-align:start}
.ext-doc-header dialog section {border-block-start:1px solid var(--affine-v2-layer-insideBorder-border,#8885);padding-block:12px}
.ext-doc-header dialog section > * + * {margin-block-start:8px}
.ext-doc-header dialog h3 {margin:0;font:600 16px/1.45 var(--affine-font-family,system-ui)}
.ext-doc-header dialog ol {list-style:none;padding-inline-start:0;margin-block-end:0}
.ext-doc-header dialog li {display:flex;align-items:center;min-inline-size:0;max-inline-size:100%}
.ext-doc-header dialog li+li::before {content:'/';opacity:.55}
.ext-doc-header dialog bdi {min-inline-size:0;max-inline-size:100%;overflow-wrap:anywhere}
`;

type Props = { workspaceId: string; docId: string; compact?: boolean };
type Entry = {
  owner: typeof host;
  workspaceId: string;
  docId: string;
  items: HeaderItem[];
};

function Status({ item }: { item: HeaderItem }) {
  const { indicator } = item;
  return indicator ? (
    <span
      className="ext-doc-status"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      title={indicator.label}
    >
      <span
        aria-hidden="true"
        className="ext-doc-dot"
        data-tone={indicator.tone}
      />
      <bdi>{indicator.label}</bdi>
    </span>
  ) : null;
}

export function PluginDocumentHeader({
  docId,
  workspaceId,
  compact = false,
}: Props) {
  usePluginRevision();
  const t = useI18n();
  const runtime = host;
  const statusId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [entry, setEntry] = useState<Entry>();
  const active =
    !!runtime &&
    runtime.binding.activeDocId === docId &&
    runtime.binding.workspace?.id === workspaceId;
  useLayoutEffect(() => {
    if (!runtime || !active) return;
    const dismiss = () => dialog.current?.close();
    const stop = observeDocumentHeader(runtime, docId, items => {
      if (!items.length) dismiss();
      setEntry({ owner: runtime, workspaceId, docId, items });
    });
    return () => {
      stop();
      dismiss();
    };
  }, [active, runtime, workspaceId, docId]);
  if (
    !active ||
    !entry ||
    entry.owner !== runtime ||
    entry.docId !== docId ||
    entry.workspaceId !== workspaceId ||
    !entry.items.length
  )
    return null;
  const title = t['com.affine.plugins.document-header']();
  const trail = t['com.affine.plugins.document-trail']();
  const close = t['com.affine.plugins.close']();
  const invoke = (item: HeaderItem, action: () => Promise<void>) => {
    if (item.busy) return;
    const button = trigger.current;
    action().catch(() => {
      if (button?.isConnected && runtime?.binding.activeDocId === docId)
        notify(t['com.affine.plugins.action-unavailable']());
    });
  };
  const button = (
    item: HeaderItem,
    control: HeaderItem['controls'][number]
  ) => (
    <button
      key={control.id}
      type="button"
      data-header-control={control.id}
      aria-pressed={control.pressed}
      disabled={control.disabled}
      aria-disabled={item.busy || control.disabled}
      title={control.label}
      onClick={() => invoke(item, control.run)}
    >
      <bdi>{control.label}</bdi>
    </button>
  );
  const crumb = (item: HeaderItem, link: HeaderItem['breadcrumbs'][number]) => (
    <button
      type="button"
      title={link.title}
      aria-disabled={item.busy}
      data-header-crumb={link.docId}
      onClick={() => invoke(item, link.open)}
    >
      <bdi>{link.title}</bdi>
    </button>
  );
  const primary = entry.items[0];
  const nearest = primary.breadcrumbs.at(-1);
  const status = entry.items.find(item => item.indicator)?.indicator;
  return (
    <div
      className="ext-doc-header"
      data-compact={compact}
      role="group"
      aria-label={title}
    >
      <style>{css}</style>
      {!compact && (
        <>
          {nearest && <nav aria-label={trail}>{crumb(primary, nearest)}</nav>}
          <Status item={primary} />
          {primary.controls
            .slice(0, 2)
            .map(control => button(primary, control))}
        </>
      )}
      {compact && status && (
        <span
          className="ext-doc-reader"
          id={statusId}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <bdi>{status.label}</bdi>
        </span>
      )}
      <button
        ref={trigger}
        type="button"
        data-header-open
        aria-haspopup="dialog"
        aria-describedby={compact && status ? statusId : undefined}
        title={status?.label ?? title}
        aria-label={title}
        onClick={() => dialog.current?.showModal()}
      >
        <Glyph />
        {compact && status && (
          <span
            className="ext-doc-dot"
            aria-hidden="true"
            data-tone={status.tone}
          />
        )}
      </button>
      <dialog
        ref={dialog}
        data-yields-to-page=""
        data-plugin-document-header=""
        aria-label={title}
        onClose={() => {
          if (document.activeElement === document.body)
            trigger.current?.focus({ preventScroll: true });
        }}
      >
        <div
          className="ext-doc-line"
          style={{ justifyContent: 'space-between' }}
        >
          <h3>{title}</h3>
          <button
            type="button"
            aria-label={close}
            title={close}
            onClick={() => dialog.current?.close()}
          >
            <Glyph path="M6 6l12 12M6 18 18 6" />
          </button>
        </div>
        {entry.items.map(item => (
          <section key={item.key} aria-label={item.owner} aria-busy={item.busy}>
            <h3>
              <bdi>{item.owner}</bdi>
            </h3>
            <Status item={item} />
            {!!item.breadcrumbs.length && (
              <nav aria-label={trail}>
                <ol className="ext-doc-line">
                  {item.breadcrumbs.map(link => (
                    <li key={link.docId}>{crumb(item, link)}</li>
                  ))}
                </ol>
              </nav>
            )}
            {!!item.controls.length && (
              <div className="ext-doc-line">
                {item.controls.map(control => button(item, control))}
              </div>
            )}
          </section>
        ))}
      </dialog>
    </div>
  );
}
