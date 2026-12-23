import { useI18n } from '@affine/i18n';
import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';

import type { DocMenu } from './doc-menus';
import { errorText } from './errors';
import { Glyph } from './glyph';
import { type Disposable, Signal } from './lifetime';
import { MountPoint } from './mount';
import type { Mount } from './plugin';
import { host, usePluginRevision } from './runtime';
import { PluginSlot } from './slots';
import {
  checkParams,
  type Panel,
  type ViewHandle,
  type ViewMount,
  type ViewParams,
  viewPath,
  type ViewProblem,
  type ViewProps,
} from './view-registry';

export type { Panel as PluginPanelInfo } from './view-registry';
export { readViewPath as readPluginViewPath } from './view-registry';

/** What a view asks of the place that shows it. */
type Place = {
  onTitle: (title: string) => void;
  onParams: (params: ViewParams, history: 'replace' | 'push') => void;
};

// Each mount gets a handle of its own, which ends with it. A call from an
// older one must not reach the view that has replaced it.
function withHandle(
  fn: ViewMount,
  place: { current: Place },
  shown: Shown
): Mount {
  return (el, props) => {
    const controller = new AbortController();
    const { signal } = controller;
    const handle: ViewHandle = {
      signal,
      get visible() {
        return shown.visible;
      },
      onDidChangeVisibility(listener: (visible: boolean) => void): Disposable {
        if (signal.aborted) {
          return { dispose() {} };
        }
        const off = shown.changed.subscribe(listener);
        const dispose = () => {
          off();
          signal.removeEventListener('abort', dispose);
        };
        signal.addEventListener('abort', dispose);
        return { dispose };
      },
      setTitle(title: string) {
        if (!signal.aborted) {
          place.current.onTitle(String(title).slice(0, 200));
        }
      },
      setParams(
        params: ViewParams,
        { history = 'replace' }: { history?: 'replace' | 'push' } = {}
      ) {
        const values = checkParams(params);
        if (!signal.aborted) {
          place.current.onParams(values, history);
        }
      },
    };
    // PluginView below makes the rest of the props.
    const complete = (next: Record<string, unknown>) => ({
      ...(next as Omit<ViewProps, 'view'>),
      view: handle,
    });
    let view: ReturnType<ViewMount> & {
      update?: (props: ViewProps) => unknown;
    };
    try {
      view = fn(el, complete(props));
    } catch (error) {
      controller.abort();
      throw error;
    }
    if (typeof view?.dispose !== 'function') {
      controller.abort();
      return view;
    }
    return {
      ...(typeof view.update === 'function' && {
        update: (next: Record<string, unknown>) =>
          view.update?.(complete(next)),
      }),
      dispose() {
        controller.abort();
        view.dispose();
      },
    };
  };
}

type Shown = { visible: boolean; changed: Signal<boolean> };

const fill: CSSProperties = {
  height: '100%',
  minHeight: 0,
  overflow: 'auto',
  overscrollBehavior: 'contain',
};
const centered: CSSProperties = {
  ...fill,
  display: 'grid',
  placeContent: 'center',
  justifyItems: 'center',
  gap: 12,
  padding: 24,
  textAlign: 'center',
  color: 'var(--affine-text-secondary-color)',
  overflowWrap: 'anywhere',
};

function Notice({
  children,
  action,
  onAction,
  role = 'status',
}: {
  children: ReactNode;
  action?: string;
  onAction?: () => void;
  role?: string;
}) {
  return (
    <div style={centered} role={role} data-testid="plugin-view-notice">
      <p style={{ margin: 0, maxWidth: 420 }}>{children}</p>
      {action && (
        <button
          type="button"
          onClick={onAction}
          style={{
            padding: '6px 14px',
            borderRadius: 8,
            border: '1px solid var(--affine-border-color)',
            color: 'var(--affine-text-primary-color)',
            background: 'var(--affine-background-primary-color)',
            cursor: 'pointer',
          }}
        >
          {action}
        </button>
      )}
    </div>
  );
}

type PluginViewProps = {
  pluginId: string;
  viewId: string;
  /** Sidebar views have no address, and main views no note beside them. */
  location: 'main' | 'sidebar';
  workspaceId: string;
  docId?: string;
  params: ViewParams;
  visible?: boolean;
  onSettings?: () => void;
} & Place;

/** One view of a plugin, or why it cannot be shown. */
export function PluginView({
  pluginId,
  viewId,
  location,
  workspaceId,
  docId,
  params,
  visible = true,
  onTitle,
  onParams,
  onSettings,
}: PluginViewProps) {
  const t = useI18n();
  const version = usePluginRevision();
  const ref = useRef<HTMLDivElement>(null);
  const point = useRef<MountPoint>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [shown] = useState<Shown>(() => ({
    visible,
    changed: new Signal<boolean>(),
  }));
  const place = useRef<Place>({ onTitle, onParams });
  useEffect(() => {
    place.current = { onTitle, onParams };
  });
  useEffect(() => {
    host?.fire(`onView:${pluginId}/${viewId}`).catch(console.error);
  }, [pluginId, viewId, version]);

  const found = host?.views.find(pluginId, viewId);
  const misplaced =
    !!found?.view && (found.view.location ?? 'main') !== location;
  const registration = misplaced ? undefined : found?.registration;
  const mount = useMemo(
    () => registration && withHandle(registration.fn, place, shown),
    [registration, shown]
  );
  const lifetime = registration?.owner.lifetime;
  const props = JSON.stringify({ params, workspaceId, docId });
  useEffect(() => {
    const el = ref.current;
    if (!el || !mount) {
      return;
    }
    const mounted = new MountPoint({
      name: 'View mount',
      open: () => {
        const container = document.createElement('div');
        Object.assign(container.style, fill);
        el.replaceChildren(container);
        return container;
      },
      close: reason => {
        el.replaceChildren();
        place.current.onTitle('');
        setError(reason ? errorText(reason) : '');
      },
    });
    point.current = mounted;
    return () => {
      point.current = null;
      mounted.dispose();
    };
  }, [mount, attempt]);
  useEffect(() => {
    if (mount && lifetime) {
      point.current?.show({ lifetime, mount, props: JSON.parse(props) });
    }
  }, [mount, lifetime, props, attempt]);
  useEffect(() => {
    if (shown.visible !== visible) {
      shown.visible = visible;
      shown.changed.emit(visible);
    }
  }, [shown, visible]);

  if (mount) {
    return (
      <>
        <div
          ref={ref}
          style={error ? { display: 'none' } : { height: '100%', minHeight: 0 }}
          data-plugin-view={`${pluginId}/${viewId}`}
        />
        {error && (
          <Notice
            role="alert"
            action={t['Retry']()}
            onAction={() => {
              setError('');
              setAttempt(attempt + 1);
            }}
          >
            {found?.name}: {error}
          </Notice>
        )}
      </>
    );
  }
  const problem: ViewProblem = misplaced
    ? 'unknown'
    : (found?.problem ?? 'missing');
  const name = found?.name ?? pluginId;
  if (problem === 'reload') {
    return (
      <Notice
        action={t['com.affine.plugins.reload']()}
        onAction={() => void host?.unsavedWork.reload().catch(console.error)}
      >
        {t['com.affine.plugins.view.reload']({ name })}
      </Notice>
    );
  }
  const retry = problem === 'failed' ? found?.retry : undefined;
  return (
    <Notice
      action={
        retry
          ? t['Retry']()
          : problem === 'loading' || !onSettings
            ? undefined
            : t['com.affine.plugins.view.settings']()
      }
      onAction={retry ? () => void retry() : onSettings}
    >
      {host
        ? t[`com.affine.plugins.view.${problem}`]({ name })
        : t['com.affine.plugins.view.off']()}
      {problem === 'failed' && found?.reason && (
        <>
          <br />
          {found.reason}
        </>
      )}
    </Notice>
  );
}

/** Name and icon of a view for its tab, also while its plugin is off. */
export function usePluginViewInfo(pluginId: string, viewId: string) {
  usePluginRevision();
  const found = host?.views.find(pluginId, viewId);
  return {
    title: found?.view?.title ?? found?.name ?? '',
    icon: <Glyph path={found?.icon} />,
  };
}

export const pluginViewPath = viewPath;

/** What plugins put beside a note, each with a tab of its own. */
export function usePluginPanels(
  pane?: object
): (Panel & { glyph: ReactElement })[] {
  usePluginRevision();
  return (host?.views.listPanels(pane) ?? []).map(panel => ({
    ...panel,
    glyph: <Glyph path={panel.icon} />,
  }));
}

/**
 * The note that plugins can already use. It stays the previous one while the
 * next note loads, so that a view changes from one to the other in place.
 */
export function usePluginDocId(pageId: string) {
  usePluginRevision();
  const [docId, setDocId] = useState<string>();
  if (docId !== pageId && host?.binding.activeDocId === pageId) {
    setDocId(pageId);
  }
  return docId;
}

export function PluginPanel({
  panel,
  pane,
  workspaceId,
  docId,
  visible,
  onSettings,
}: {
  panel: Panel;
  pane?: object;
  workspaceId: string;
  docId: string;
  visible: boolean;
  onSettings?: () => void;
}) {
  const { tab, kind, pluginId, id } = panel;
  const place = useMemo<Place>(
    () => ({
      onTitle(title) {
        if ((host?.views.panel(tab, pane)?.title ?? '') !== title) {
          host?.views.setPanel(tab, { title }, pane);
        }
      },
      onParams: params => host?.views.setPanel(tab, { params }, pane),
    }),
    [tab, pane]
  );
  if (kind === 'slot') {
    return (
      <PluginSlot
        id="doc.sidebar"
        owner={pluginId}
        only={id}
        docId={docId}
        workspaceId={workspaceId}
      />
    );
  }
  return (
    <PluginView
      pluginId={pluginId}
      viewId={id}
      location="sidebar"
      workspaceId={workspaceId}
      docId={docId}
      params={host?.views.panel(tab, pane)?.params ?? {}}
      visible={visible}
      onSettings={onSettings}
      {...place}
    />
  );
}

/**
 * Plugin commands for a menu about these notes. Render it with the menu. If it
 * stands for several places, a command for more than one of them comes once.
 */
export function usePluginMenu(menu: DocMenu | DocMenu[], docIds: string[]) {
  usePluginRevision();
  const items = host?.docMenus.list(menu, docIds) ?? [];
  const offered = items.length > 0;
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const key = docIds.join();
  useEffect(() => {
    // Ask now, so that the answer is there when the user picks something.
    if (offered) {
      key.split(',').forEach(id => host?.binding.access?.refresh(id));
    }
  }, [offered, key]);
  useEffect(() => host?.binding.accessChanged.subscribe(refresh), []);
  return items.map(item => ({
    ...item,
    glyph: item.icon ? <Glyph path={item.icon} /> : <Glyph />,
  }));
}
