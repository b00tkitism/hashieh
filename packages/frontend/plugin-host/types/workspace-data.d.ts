/**
 * Copy what plugins keep on this device for a local workspace to the cloud
 * workspace that replaces it. False if that failed. The user has been told
 * then, and the local workspace must stay.
 */
export function copyPluginData(
  from: string,
  to: string,
  account: string
): Promise<boolean>;

/** Delete what plugins keep on this device for a deleted workspace. */
export function deletePluginData(workspace: string, local?: boolean): Promise<void>;

/** Release the fence when the original local workspace cannot be deleted. */
export function cancelRecordMove(workspace: string, destination: string): Promise<void>;
