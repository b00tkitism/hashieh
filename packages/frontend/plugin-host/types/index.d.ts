import {
  StoreExtensionProvider,
  ViewExtensionProvider,
} from '@blocksuite/affine/ext-loader';
import type { ReactElement } from 'react';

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

export function usePluginWorkspace(workspace: unknown): void;

export function PluginDocument(props: {
  workspace: unknown;
  id: string;
  readonly: boolean;
  /** Shown over the page, such as a peek view. The page returns after it. */
  overlay?: boolean;
}): null;

export function PluginSettings(props?: { pluginId?: string }): ReactElement;

export function usePluginSettingsTabs(): {
  key: `plugin:${string}`;
  title: string;
  testId: string;
}[];

export function MobilePluginSheet(): ReactElement | null;

export function PluginSlot(props: {
  id: string;
  [key: string]: unknown;
}): ReactElement | null;

export function usePluginSlot(id: string): boolean;

export function usePluginRevision(): number;

export function useEditorRevision(): number;
