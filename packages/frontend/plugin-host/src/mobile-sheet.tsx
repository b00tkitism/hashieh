import { useI18n } from '@affine/i18n';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';

import type { Choice } from './actions';
import { installControlStyle } from './control-style';
import { accessRequested, reviewWorkspace } from './deployment-mode';
import { errorText } from './errors';
import { Glyph } from './glyph';
import { panelStyle } from './panel-style';
import { isEnabled } from './plugin';
import { editor, host } from './runtime';
import { PluginSlot, usePluginSlot } from './slots';
import type { Target } from './targets';
import { mobileSheets, notify } from './ui';
import type { Panel } from './view-registry';
import { PluginPanel, usePluginPanels } from './views';

/**
 * Lives beside the pages of a workspace, so that a view in it survives going
 * from one note to another. `place` is the address of the page in front.
 */
export function MobilePluginSheet({
  place,
  hidden,
  onSettings,
}: {
  place: string;
  hidden: boolean;
  onSettings?: () => void;
}) {
  const t = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const bindSheet = useCallback((element: HTMLDialogElement | null) => {
    if (dialog.current) mobileSheets.delete(dialog.current);
    dialog.current = element;
    if (element) mobileSheets.add(element);
  }, []);
  const [targets, setTargets] = useState<Target[]>([]);
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState(false);
  const capture = useRef<Target[]>([]);
  const appSidebar = usePluginSlot('app.sidebar');
  const panels = usePluginPanels();
  const runtime = host;
  const workspaceId = runtime?.binding.current?.id;
  const docId = runtime?.binding.activeDocId;
  const [open, setOpen] = useState(false);
  // The view in the sheet, and those that stay alive behind it.
  const [shown, setShown] = useState<string>();
  const [kept, setKept] = useState<{ workspaceId?: string; tabs: string[] }>({
    tabs: [],
  });
  const [lastDocId, setLastDocId] = useState<string>();
  if (kept.workspaceId !== workspaceId) {
    setKept({ workspaceId, tabs: [] });
    setLastDocId(undefined);
    setShown(undefined);
  } else if (docId && docId !== lastDocId) {
    setLastDocId(docId);
  }
  const show = (tab: string) => {
    setShown(tab);
    setKept(({ workspaceId, tabs }) => ({
      workspaceId,
      tabs: tabs.includes(tab) ? tabs : [...tabs, tab],
    }));
  };
  useEffect(
    () =>
      runtime?.views.requested.subscribe(tab => {
        show(tab);
        setOpen(true);
        if (!dialog.current?.open) {
          dialog.current?.showModal();
        }
      }),
    [runtime]
  );
  useEffect(() => dialog.current?.close(), [place]);
  if (!runtime) {
    return null;
  }
  const main = runtime.views.listMain();
  const slots = docId ? panels.filter(({ kind }) => kind === 'slot') : [];
  const beside = panels.filter(({ kind }) => kind === 'view');
  const current = docId ? beside.find(({ tab }) => tab === shown) : undefined;
  const commands = [...runtime.entries.values()]
    .filter(entry => isEnabled(entry.status))
    .flatMap(entry => runtime.commandsOf(entry));
  const review = reviewWorkspace(runtime);
  const offered =
    !!review ||
    appSidebar ||
    main.length > 0 ||
    (docId
      ? commands.length > 0 || panels.length > 0
      : commands.some(({ editor }) => !editor));
  if (!offered && !beside.length) {
    return null;
  }
  const actions = runtime.actions.forTargets(targets, 'mobile');
  const excerpt = targets
    .flatMap(({ selected }) => selected || [])
    .join(' ')
    .slice(0, 500);
  const act = (id: string, choice?: string) => {
    dialog.current?.close();
    editor?.run(id, targets, 'mobile', undefined, choice).catch(console.error);
  };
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
  installControlStyle();
  return (
    <>
      <style>{panelStyle}</style>
      <button
        className="ext-launcher"
        hidden={hidden || !offered}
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
          setShown(undefined);
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        <Glyph />
      </button>
      <dialog
        ref={bindSheet}
        className="affine-ext-panel affine-ext-sheet"
        data-plugin-sheet
        aria-label={t['com.affine.plugins.title']()}
        onClose={() => setOpen(false)}
        onCancel={event => {
          // Back leaves the view first, then the sheet.
          if (current && event.target === event.currentTarget) {
            event.preventDefault();
            setShown(undefined);
          }
        }}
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
          {current && (
            <button
              className="ext-back"
              aria-label={t['com.affine.plugins.view.back']()}
              onClick={() => setShown(undefined)}
            >
              <Glyph path="m15 6-6 6 6 6" />
            </button>
          )}
          <h3>
            {current
              ? current.title
              : actions.length
                ? excerpt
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
            <Glyph path="M6 6l12 12M18 6 6 18" />
          </button>
        </div>
        {!!workspaceId &&
          !!lastDocId &&
          beside.map(panel => {
            const front = open && panel === current;
            const alive = panel.keepMounted && kept.tabs.includes(panel.tab);
            return front || alive ? (
              <div key={panel.tab} className="ext-view" hidden={!front}>
                <PluginPanel
                  panel={panel}
                  workspaceId={workspaceId}
                  docId={lastDocId}
                  visible={front}
                  onSettings={
                    onSettings &&
                    (() => {
                      // The settings would open behind this dialog.
                      dialog.current?.close();
                      onSettings();
                    })
                  }
                />
              </div>
            ) : null;
          })}
        <div className="ext-content" hidden={!!current}>
          {!!actions.length && (
            <>
              {excerpt && (
                <p className="ext-excerpt" dir="auto">
                  {excerpt}
                </p>
              )}
              <div className="ext-actions">
                {actions.map(({ id, title, icon, items, ...item }, index) => (
                  <Fragment key={id}>
                    {index > 0 && item.group !== actions[index - 1].group && (
                      <hr />
                    )}
                    {items ? (
                      <div role="group" aria-label={title}>
                        <p className="ext-caption">{title}</p>
                        {items.map(choice => (
                          <ActionButton
                            key={choice.id}
                            {...choice}
                            icon={choice.icon ?? icon}
                            disabled={item.disabled || choice.disabled}
                            onClick={() => act(id, choice.id)}
                          />
                        ))}
                      </div>
                    ) : (
                      <ActionButton
                        {...item}
                        title={title}
                        icon={icon}
                        onClick={() => act(id)}
                      />
                    )}
                  </Fragment>
                ))}
              </div>
            </>
          )}
          {workspaceId &&
            docId &&
            slots.map(panel => (
              <section key={panel.tab} aria-label={panel.title}>
                {slots.length > 1 && <h4>{panel.title}</h4>}
                <PluginPanel
                  panel={panel}
                  workspaceId={workspaceId}
                  docId={docId}
                  visible={open}
                />
              </section>
            ))}
          {main.length + (docId ? beside.length : 0) > 0 && (
            <nav
              className="ext-views"
              aria-label={t['com.affine.plugins.view.list']()}
            >
              {main.map(({ pluginId, view, icon }) => (
                <ViewButton
                  key={`${pluginId}/${view.id}`}
                  title={view.title}
                  icon={icon}
                  onClick={() => {
                    dialog.current?.close();
                    runtime.views.open(pluginId, view);
                  }}
                />
              ))}
              {docId &&
                beside.map(panel => (
                  <ViewButton
                    key={panel.tab}
                    title={panel.title}
                    icon={panel.icon}
                    onClick={() => show(panel.tab)}
                  />
                ))}
            </nav>
          )}
          <div className="ext-mobile-nav">
            <PluginSlot id="app.sidebar" />
          </div>
          {review && (
            <button
              type="button"
              data-review-access-trigger=""
              onClick={() => {
                dialog.current?.close();
                accessRequested.emit();
              }}
            >
              {t['com.affine.plugins.review-access']()}
            </button>
          )}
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

function ActionButton({
  title,
  icon,
  active,
  disabled,
  onClick,
}: Omit<Choice, 'id'> & { onClick: () => void }) {
  return (
    <button aria-pressed={active} disabled={disabled} onClick={onClick}>
      <Glyph path={icon} />
      <span dir="auto">{title}</span>
      {active && <Glyph path="m5 12 5 5 9-10" />}
    </button>
  );
}

function ViewButton({
  title,
  icon,
  onClick,
}: Pick<Panel, 'title' | 'icon'> & { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick}>
      <Glyph path={icon} />
      {title}
    </button>
  );
}
