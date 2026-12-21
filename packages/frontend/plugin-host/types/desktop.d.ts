import type { IpcMainInvokeEvent } from 'electron';

export function checkPluginSafeMode(): void;
export const pluginHandlers: {
  safeMode(event: IpcMainInvokeEvent): Promise<boolean>;
};
