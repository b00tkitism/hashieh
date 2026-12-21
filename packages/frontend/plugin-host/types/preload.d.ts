export type Desktop = { safeMode(): Promise<boolean> };
export function pluginPreload(ipc: Desktop): () => Desktop | undefined;
