import { z } from 'zod';

import type { Platform } from './manifest';
import type { Options } from './plugin';
import { features } from './sdk-version';

// A required feature may first be added by a later client. Unknown names
// must block this release without making the whole manifest unreadable.
const feature = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const maxFeatureNames = 128;
const names = z.array(feature).max(maxFeatureNames);
const unique = (values: string[]) => new Set(values).size === values.length;
export const requiredFeatures = names.min(1).refine(unique);
export const queriedFeatures = names.refine(unique);

export type FeatureOverrides = {
  /** Models a host whose SDK predates some features. */
  unsupported?: ReadonlySet<string>;
  /** A normally supported device service is absent in this host process. */
  unavailable?: ReadonlySet<string>;
};

const platforms = new Map<string, readonly Platform[]>([
  ['desktop-backups', ['desktop']],
  ['system-shortcuts', ['desktop']],
  ['native-actions', ['desktop', 'android']],
  ['record-native-push', ['desktop', 'android']],
  ['record-persistent-cache', ['desktop', 'android']],
  ['mobile-actions', ['mobile', 'android', 'ios']],
]);

// A browser can throw a SecurityError even while testing for a storage API.
// Never open a database, choose a folder, create a worker or ask for access.
function available(probe: () => boolean) {
  try {
    return probe();
  } catch {
    return false;
  }
}

/** Use capabilities known before configure(), independent of the current
 * workspace, user permissions, or network connection. */
export function featureOverrides(options: Options): FeatureOverrides {
  const unavailable = new Set<string>();
  if (!options.managementOnly) {
    if (!options.systemShortcut) unavailable.add('system-shortcuts');
    if (!options.nativeActions) unavailable.add('native-actions');
    if (!options.recordPush) unavailable.add('record-native-push');
    const database = available(
      () => typeof indexedDB !== 'undefined' && !!indexedDB
    );
    if (
      !database ||
      !options.recordSession ||
      !available(
        () => globalThis.isSecureContext && !!globalThis.crypto?.subtle
      )
    )
      unavailable.add('record-persistent-cache');
    if (
      !database ||
      !available(() => typeof IDBKeyRange !== 'undefined' && !!IDBKeyRange)
    )
      unavailable.add('local-collections');
    const device = globalThis as typeof globalThis & {
      showDirectoryPicker?: unknown;
    };
    if (
      !database ||
      !available(() => typeof device.showDirectoryPicker === 'function')
    )
      unavailable.add('directories');
    const workers = available(() => typeof Worker === 'function');
    if (!workers) unavailable.add('worker-calls');
    if ((!workers && !options.isolatedRuntime) || !database)
      unavailable.add('isolated-execution');
    if (
      !available(
        () =>
          typeof globalThis.navigator?.clipboard?.write === 'function' &&
          typeof ClipboardItem !== 'undefined' &&
          ClipboardItem.supports?.('text/html') !== false
      )
    )
      unavailable.add('clipboard-transfer');
  }
  return { unsupported: new Set(options.unsupportedFeatures), unavailable };
}

type Recovery = 'none' | 'update-client' | 'switch-platform' | 'check-runtime';
export function compatibility(
  names: readonly string[],
  platform: Platform,
  overrides?: FeatureOverrides
) {
  const missing: string[] = [];
  let recovery: Recovery = 'none';
  for (const name of names) {
    const supported = platforms.get(name);
    if (!features.has(name) || overrides?.unsupported?.has(name)) {
      recovery = 'update-client';
    } else if (supported && !supported.includes(platform)) {
      if (recovery !== 'update-client') recovery = 'switch-platform';
    } else if (overrides?.unavailable?.has(name)) {
      if (recovery === 'none') recovery = 'check-runtime';
    } else continue;
    missing.push(name);
  }
  return { supported: !missing.length, missing, recovery };
}

export function supportsPlatform(
  platforms: readonly Platform[],
  platform: Platform
) {
  return (
    platforms.includes(platform) ||
    (['ios', 'android'].includes(platform) && platforms.includes('mobile'))
  );
}
