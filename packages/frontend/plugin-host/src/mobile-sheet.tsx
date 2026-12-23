import { useI18n } from '@affine/i18n';
import { useRef, useState } from 'react';

import { errorText } from './errors';
import { Glyph } from './glyph';
import { panelStyle } from './panel-style';
import { isEnabled } from './plugin';
import { editor, host } from './runtime';
import { PluginSlot, usePluginSlot } from './slots';
import type { Target } from './targets';
import { notify } from './ui';

export function MobilePluginSheet() {
  const t = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState(false);
  const capture = useRef<Target[]>([]);
  const sidebar = usePluginSlot('doc.sidebar');
  const appSidebar = usePluginSlot('app.sidebar');
  const runtime = host;
  if (!runtime) {
    return null;
  }
  const commands = [...runtime.entries.values()]
    .filter(entry => isEnabled(entry.status))
    .flatMap(entry => entry.manifest.contributes.commands);
  if (!sidebar && !appSidebar && !commands.length) {
    return null;
  }
  const at = targets.length === 1 ? targets[0] : undefined;
  const actions = at ? runtime.actions.forTarget(at, 'mobile') : [];
  const visible = commands.filter(
    command =>
      // The list above has the others. This one works like the palette.
      !actions.some(({ id }) => id === command.id) &&
      (!command.editor ||
        runtime.actions.resolve(command.id, targets, 'palette')) &&
      [command.title, ...(command.editor?.aliases ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(filter.trim().toLowerCase())
  );
  return (
    <>
      <style>{panelStyle}</style>
      <button
        className="ext-launcher"
        aria-label={t['com.affine.plugins.title']()}
        aria-haspopup="dialog"
        onPointerDown={event => {
          if (event.pointerType === 'mouse') {
            event.preventDefault();
          }
          capture.current = runtime.actions.read();
        }}
        onClick={event => {
          const captured = event.detail ? capture.current : [];
          setTargets(captured.length ? captured : runtime.actions.read());
          capture.current = [];
          setFilter('');
          setExpanded(false);
          dialog.current?.showModal();
        }}
      >
        <Glyph />
      </button>
      <dialog
        ref={dialog}
        className="affine-ext-panel affine-ext-sheet"
        aria-label={t['com.affine.plugins.title']()}
        onClick={event => {
          if (
            event.target === event.currentTarget &&
            event.clientY < event.currentTarget.getBoundingClientRect().top
          ) {
            dialog.current?.close();
          }
        }}
      >
        <div className="ext-heading">
          <h3>
            {actions.length
              ? at?.selected
                ? t['com.affine.plugins.selected-text']()
                : t['com.affine.plugins.block-actions']()
              : t['com.affine.plugins.title']()}
          </h3>
          <button
            className="ext-close"
            aria-label={t['com.affine.plugins.close']()}
            onClick={() => dialog.current?.close()}
          >
            {t['com.affine.plugins.close']()}
          </button>
        </div>
        <div className="ext-content">
          {!!actions.length && at && (
            <>
              {at.selected && <p className="ext-excerpt">{at.selected}</p>}
              <div className="ext-actions">
                {actions.map(item => (
                  <button
                    key={item.id}
                    onClick={() => {
                      dialog.current?.close();
                      editor?.run(item.id, [at], 'mobile').catch(console.error);
                    }}
                  >
                    <Glyph path={item.icon} />
                    {item.title}
                  </button>
                ))}
              </div>
            </>
          )}
          <PluginSlot
            id="doc.sidebar"
            docId={runtime.binding.activeDocId}
            workspaceId={runtime.binding.current?.id}
          />
          <div className="ext-mobile-nav">
            <PluginSlot id="app.sidebar" />
          </div>
          {commands.length > 0 && (
            <details
              open={expanded}
              onToggle={event => setExpanded(event.currentTarget.open)}
            >
              <summary>{t['com.affine.plugins.commands']()}</summary>
              {expanded && (
                <input
                  type="search"
                  className="ext-field"
                  aria-label={t['com.affine.plugins.find-command']()}
                  placeholder={t['com.affine.plugins.find-command']()}
                  value={filter}
                  onChange={event => setFilter(event.target.value)}
                />
              )}
              {!visible.length && (
                <div className="ext-empty">
                  {t['com.affine.plugins.no-commands']()}
                </div>
              )}
              {visible.map(command => (
                <button
                  type="button"
                  key={command.id}
                  onClick={() => {
                    dialog.current?.close();
                    const running =
                      command.editor && editor
                        ? editor.run(command.id, targets, 'palette')
                        : runtime.execute(command.id);
                    running.catch(error => notify(errorText(error)));
                  }}
                >
                  {command.title}
                </button>
              ))}
            </details>
          )}
        </div>
      </dialog>
    </>
  );
}
