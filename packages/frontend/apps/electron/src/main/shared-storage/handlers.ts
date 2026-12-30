import { Subject } from 'rxjs';

import type { NamespaceHandlers } from '../type';
import { globalCacheStorage, globalStateStorage } from './storage';

// Subjects used by shared-storage/events.ts to broadcast updates to all renderer processes
export const globalStateUpdates$ = new Subject<Record<string, any>>();
export const globalCacheUpdates$ = new Subject<Record<string, any>>();

// Revision maps; main generates the next value each time
const globalStateRevisions = new Map<string, number>();
const globalCacheRevisions = new Map<string, number>();

function nextRev(revisions: Map<string, number>, key: string) {
  const r = (revisions.get(key) ?? 0) + 1;
  revisions.set(key, r);
  return r;
}

const editorKey = 'editor-setting';
type EditorPatch = { key: string; value: string; expected?: number };
function currentEditorSettings() {
  const v = globalStateStorage.get<Record<string, string>>(editorKey);
  if (v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v)))
    throw new Error('Invalid editor settings');
  return { v, r: globalStateRevisions.get(editorKey) ?? 0 };
}

function publishEditorSettings(v: Record<string, string> | undefined) {
  const r = nextRev(globalStateRevisions, editorKey);
  if (v === undefined) globalStateStorage.del(editorKey);
  else globalStateStorage.set(editorKey, v);
  globalStateUpdates$.next({ [editorKey]: { v, r } });
  return r;
}

export const sharedStorageHandlers = {
  readEditorSettings: async _e => currentEditorSettings(),

  // Check and merge in one main-process turn. Native controls also write
  // one field, so a delayed renderer never replaces another window's values.
  patchEditorSetting: async (_e, { key, value, expected }: EditorPatch) => {
    if (
      typeof key !== 'string' ||
      !key ||
      ['__proto__', 'prototype', 'constructor'].includes(key) ||
      typeof value !== 'string' ||
      (expected !== undefined && !Number.isSafeInteger(expected))
    )
      throw new Error('Invalid editor setting');
    const before = currentEditorSettings();
    if (expected !== undefined && expected !== before.r)
      return { ...before, applied: false };
    const next = { ...before.v, [key]: value };
    const r = publishEditorSettings(next);
    if (expected !== undefined) {
      try {
        await globalStateStorage.flush();
      } catch (error) {
        if (globalStateRevisions.get(editorKey) === r)
          publishEditorSettings(before.v);
        throw error;
      }
    }
    const latest = currentEditorSettings();
    return { ...latest, applied: latest.r === r };
  },
  getAllGlobalState: async () => {
    return globalStateStorage.all();
  },
  getAllGlobalCache: async () => {
    return globalCacheStorage.all();
  },

  setGlobalState: async (_e, key: string, value: any, sourceId?: string) => {
    const rev = nextRev(globalStateRevisions, key);
    globalStateStorage.set(key, value);
    globalStateUpdates$.next({ [key]: { v: value, r: rev, s: sourceId } });
  },
  delGlobalState: async (_e, key: string, sourceId?: string) => {
    const rev = nextRev(globalStateRevisions, key);
    globalStateStorage.del(key);
    globalStateUpdates$.next({ [key]: { v: undefined, r: rev, s: sourceId } });
  },
  clearGlobalState: async (_e, sourceId?: string) => {
    const editorRev = nextRev(globalStateRevisions, editorKey);
    globalStateRevisions.clear();
    globalStateRevisions.set(editorKey, editorRev);
    globalStateStorage.clear();
    globalStateUpdates$.next({
      '*': { v: undefined, r: 0, s: sourceId },
      [editorKey]: { v: undefined, r: editorRev },
    });
  },

  setGlobalCache: async (_e, key: string, value: any, sourceId?: string) => {
    const rev = nextRev(globalCacheRevisions, key);
    globalCacheStorage.set(key, value);
    globalCacheUpdates$.next({ [key]: { v: value, r: rev, s: sourceId } });
  },
  delGlobalCache: async (_e, key: string, sourceId?: string) => {
    const rev = nextRev(globalCacheRevisions, key);
    globalCacheStorage.del(key);
    globalCacheUpdates$.next({ [key]: { v: undefined, r: rev, s: sourceId } });
  },
  clearGlobalCache: async (_e, sourceId?: string) => {
    globalCacheRevisions.clear();
    globalCacheStorage.clear();
    globalCacheUpdates$.next({ '*': { v: undefined, r: 0, s: sourceId } });
  },
} satisfies NamespaceHandlers;
