import { useI18n } from '@affine/i18n';
import { useEffect, useId, useRef } from 'react';

import { auditVisible } from './access-audit-store';
import { reviewWorkspace } from './deployment-mode';
import type { Host } from './host';
import { PluginGrants } from './plugin-grants';
import { usePluginRevision } from './runtime';
import { settingsStyle } from './settings-style';
import { SystemShortcutPermissions } from './shortcut-settings';
import { WorkspaceExtensionSettings } from './workspace-extension-settings';

const style = `
dialog[data-review-access] {
  margin: auto;
  width: min(580px, calc(100vw - 24px));
  max-height: min(80dvh, 760px);
  padding: 0;
  border: 1px solid var(--affine-v2-layer-insideBorder-border, #8884);
  border-radius: 14px;
  color: var(--affine-v2-text-primary, inherit);
  background: var(--affine-background-overlay-panel-color, Canvas);
  box-shadow: 0 16px 48px #0002;
  overscroll-behavior: contain;
}
dialog[data-review-access]::backdrop {background: rgb(0 0 0 / 32%)}
dialog[data-review-access] header {
  position: sticky;
  inset-block-start: 0;
  z-index: 1;
  background: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-block-end: 1px solid var(--affine-v2-layer-insideBorder-border, #8884);
}
dialog[data-review-access] header h2 {margin: 0; font-size: 17px}
dialog[data-review-access] header button {
  cursor: pointer;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--affine-v2-layer-background-hoverOverlay, #8882);
}
dialog[data-review-access] .ext-settings {padding-block: 4px 16px}
dialog[data-review-access] .ext-access-entry {padding: 10px 0; border-block-end: 1px solid var(--line)}
dialog[data-review-access] .ext-access-entry > summary {cursor: pointer; font-weight: 500; padding: 5px 0}
dialog[data-review-access] .ext-access-entry:last-child {border-block-end: 0}
`;

/** Only personal grants, active system bindings and workspace policy. */
export function AccessDialog({
  runtime,
  onDismiss,
}: {
  runtime: Host;
  onDismiss: () => void;
}) {
  const t = useI18n();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  usePluginRevision();
  const workspace = reviewWorkspace(runtime);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (!workspace) onDismiss();
  }, [workspace, onDismiss]);
  if (!workspace) return null;
  return (
    <dialog
      ref={dialog}
      data-review-access=""
      aria-labelledby={title}
      onClose={event => {
        if (!event.currentTarget.open) onDismiss();
      }}
    >
      <style>{settingsStyle + style}</style>
      <header>
        <h2 id={title}>{t['com.affine.plugins.review-access']()}</h2>
        <button type="button" onClick={() => dialog.current?.close()}>
          {t['com.affine.plugins.close']()}
        </button>
      </header>
      <div className="ext-settings">
        <WorkspaceExtensionSettings runtime={runtime} busy={false} />
        {runtime.reviewSharedData && (
          <div className="ext-line">
            <p>{t['com.affine.plugins.shared-data.notice']()}</p>
            <button
              type="button"
              onClick={() => {
                dialog.current?.close();
                runtime.reviewSharedData?.();
              }}
            >
              {t['com.affine.plugins.shared-data.review']()}
            </button>
          </div>
        )}
        {[...runtime.entries.values()].map(entry => {
          const { id, name } = entry.manifest;
          if (!entry.source.deployment) return null;
          return (
            <div key={id}>
              <SystemShortcutPermissions entry={entry} runtime={runtime} />
              {(runtime.grants.list(entry).length > 0 ||
                auditVisible(runtime, entry)) && (
                <details className="ext-access-entry">
                  <summary>
                    <bdi>{name}</bdi>
                  </summary>
                  <PluginGrants runtime={runtime} entry={entry} />
                </details>
              )}
            </div>
          );
        })}
      </div>
    </dialog>
  );
}
