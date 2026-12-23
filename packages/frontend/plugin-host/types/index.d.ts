import {
  StoreExtensionProvider,
  ViewExtensionProvider,
} from '@blocksuite/affine/ext-loader';
import type { ReactElement, SVGAttributes } from 'react';

export class PluginViewBridge extends ViewExtensionProvider {}

export class PluginStoreBridge extends StoreExtensionProvider {}

export function pluginSchemas(): import('@blocksuite/affine/store').BlockSchemaType[];

export function configurePluginHostModule(framework: import('@toeverything/infra').Framework): void;

export function bootPluginHost(
  platform: 'web' | 'ios' | 'android' | 'mobile' | 'desktop',
  native?: {
    /** Encrypted storage. Rejecting or omitting it falls back to the browser. */
    secrets?: (
      request: import('./preload').SecretRequest
    ) => Promise<import('./preload').SecretResponse>;
    /** Requests without CORS. Omitting it uses the browser's fetch. */
    net?: (
      request: import('./preload').NetRequest
    ) => Promise<import('./preload').NetResponse>;
    openExternal?: (url: string) => void;
  }
): Promise<void>;

/** Hand over every URL that opened the app. False if no plugin owns it. */
export function receivePluginCallback(address: string): boolean;

export function PluginStartup(): ReactElement | null;

/** Without a workbench, the page has to pass `openNote`. */
export function usePluginWorkspace(
  workspace: unknown,
  openNote?: (
    docId: string,
    blockId?: string,
    mode?: 'page' | 'edgeless'
  ) => void
): void;

export function PluginDocument(props: {
  workspace: unknown;
  id: string;
  readonly: boolean;
  /** Why it is, for plugins that explain it to the user. */
  reason?:
    | 'permission'
    | 'user-mode'
    | 'mobile-editing-disabled'
    | 'shared'
    | 'trash';
  /** Shown over the page, such as a peek view. The page returns after it. */
  overlay?: boolean;
}): null;

export function PluginSettings(props?: { pluginId?: string }): ReactElement;

export function usePluginSettingsTabs(): {
  key: `plugin:${string}`;
  title: string;
  testId: string;
}[];

/** How many plugins have a version that waits for the user. */
export function usePluginUpdateCount(): number;

/**
 * The button and sheet with everything plugins offer. `hidden` removes the
 * button, not the sheet. Views in it stay alive. `place` closes it on change.
 */
export function MobilePluginSheet(props: {
  place: string;
  hidden: boolean;
  onSettings: () => void;
}): ReactElement | null;

export function PluginSlot(props: {
  id: string;
  [key: string]: unknown;
}): ReactElement | null;

export type PluginPanelInfo = {
  /** Unique, and the same after a reload. */
  tab: string;
  kind: 'view' | 'slot';
  pluginId: string;
  id: string;
  title: string;
  icon?: string;
  /** Keep it mounted behind other tabs once the user has opened it. */
  keepMounted: boolean;
};

/**
 * The tabs of plugins beside a note. Each `pane` of a split view keeps titles
 * and parameters of its own; pass the same object to PluginPanel.
 */
export function usePluginPanels(pane?: object): (PluginPanelInfo & {
  glyph: ReactElement;
})[];

export function PluginPanel(props: {
  panel: PluginPanelInfo;
  pane?: object;
  workspaceId: string;
  docId: string;
  visible: boolean;
  onSettings?: () => void;
}): ReactElement;

/** The open note once plugins can use it, and the previous one until then. */
export function usePluginDocId(pageId: string): string | undefined;

/** A view of a plugin, or a message when it cannot be shown. */
export function PluginView(props: {
  pluginId: string;
  viewId: string;
  location: 'main' | 'sidebar';
  workspaceId: string;
  docId?: string;
  params: Record<string, string>;
  visible?: boolean;
  /** An empty title restores the one from the manifest. */
  onTitle: (title: string) => void;
  onParams: (
    params: Record<string, string>,
    history: 'replace' | 'push'
  ) => void;
  onSettings?: () => void;
}): ReactElement;

/** The title is empty for a plugin that is not installed. */
export function usePluginViewInfo(
  pluginId: string,
  viewId: string
): { title: string; icon: ReactElement };

/** The address of a main view, below its workspace. */
export function pluginViewPath(
  pluginId: string,
  viewId: string,
  params: Record<string, string>
): string;

export function readPluginViewPath(
  pathname: string,
  search: string
):
  | { pluginId: string; id: string; params: Record<string, string> }
  | undefined;

type PluginMenu = 'doc.header' | 'doc.menu' | 'docs.context' | 'app.export';

/** With several places, a command for more than one of them comes once. */
export function usePluginMenu(
  menu: PluginMenu | PluginMenu[],
  docIds: string[]
): {
  id: string;
  title: string;
  icon?: string;
  glyph: ReactElement<SVGAttributes<SVGElement>>;
  disabled: boolean;
  run: () => void;
}[];

export function usePluginSlot(id: string): boolean;

export function usePluginRevision(): number;

export function useEditorRevision(): number;
