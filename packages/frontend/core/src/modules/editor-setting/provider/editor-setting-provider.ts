import { createIdentifier } from '@toeverything/infra';
import type { Observable } from 'rxjs';

import type { Server } from '../../cloud';
import type { GlobalState } from '../../storage';
import type { UserDBWithTables } from '../../userspace/entities/user-db';

export interface EditorSettingProvider {
  /** The active backing store. A null database is the device fallback. */
  readonly storage?: {
    server: Server;
    db: UserDBWithTables | null;
    device?: GlobalState['editorSettings'];
  };
  get?(key: string): string | undefined;
  set(key: string, value: string): void;
  watchAll(): Observable<Record<string, string>>;
}

export const EditorSettingProvider = createIdentifier<EditorSettingProvider>(
  'EditorSettingProvider'
);
