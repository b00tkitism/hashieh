import { LiveData, Store } from '@toeverything/infra';
import { switchMap } from 'rxjs';

import { AuthService, type WorkspaceServerService } from '../../cloud';
import type { GlobalState } from '../../storage';
import type { WorkspaceService } from '../../workspace';
import { type ReadwiseConfig } from '../type';

export class ReadwiseStore extends Store {
  constructor(
    private readonly globalState: GlobalState,
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceServerService: WorkspaceServerService
  ) {
    super();
  }

  private _getKey({
    userId,
    workspaceId,
  }: {
    userId: string;
    workspaceId: string;
  }) {
    return `readwise:${userId}:${workspaceId}`;
  }

  authService = this.workspaceServerService.server?.scope.get(AuthService);
  workspaceId = this.workspaceService.workspace.id;

  userId$ =
    this.workspaceService.workspace.meta.flavour === 'local' ||
    !this.authService
      ? new LiveData('__local__')
      : this.authService.session.account$.map(
          account => account?.id ?? '__local__'
        );

  getUserId() {
    return this.workspaceService.workspace.meta.flavour === 'local' ||
      !this.authService
      ? '__local__'
      : (this.authService.session.account$.value?.id ?? '__local__');
  }

  storageKey$() {
    const workspaceId = this.workspaceService.workspace.id;
    return this.userId$.map(userId => this._getKey({ userId, workspaceId }));
  }

  getStorageKey() {
    const userId = this.getUserId();
    const workspaceId = this.workspaceService.workspace.id;
    return this._getKey({ userId, workspaceId });
  }

  /** Capture the current workspace/user binding without disclosing any
   * connection fields to consumers. A review is bound to this exact account. */
  connection(workspaceId: string, accountId: string | null) {
    const local = this.workspaceService.workspace.meta.flavour === 'local';
    const owner = local ? '__local__' : accountId;
    const matches = () =>
      !!owner &&
      this.workspaceId === workspaceId &&
      this.getUserId() === owner &&
      (local
        ? accountId === null
        : accountId !== '__local__' &&
          this.workspaceServerService.server?.account$.value?.id === owner);
    if (!matches()) return;
    const key = this.getStorageKey();
    const settings = this.getSetting();
    const configured =
      typeof settings?.token === 'string' && settings.token.trim().length > 0;
    const safe = () => matches() && key === this.getStorageKey();
    const same = (other: ReadwiseConfig | undefined) =>
      other?.token === settings?.token &&
      other?.lastImportedAt === settings?.lastImportedAt &&
      other?.updateStrategy === settings?.updateStrategy &&
      other?.syncNewHighlights === settings?.syncNewHighlights &&
      JSON.stringify(other?.tags) === JSON.stringify(settings?.tags);
    return {
      configured,
      canImport:
        configured &&
        (!settings?.updateStrategy || settings.updateStrategy === 'append'),
      valid: () => safe() && same(this.getSetting()),
      watch: (changed: () => void) => {
        const sub = this.globalState.watch<ReadwiseConfig>(key).subscribe({
          next: current => {
            if (!safe() || !same(current)) changed();
          },
          error: changed,
          complete: changed,
        });
        return () => sub.unsubscribe();
      },
    };
  }

  async waitForReview(tables: string[], signal: AbortSignal) {
    const { workspace } = this.workspaceService;
    const pending = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    pending.throwIfAborted();
    const { doc } = workspace.engine;
    await Promise.all(
      tables.map(async id => {
        await doc.waitForDocLoaded(id, pending);
        if (workspace.meta.flavour !== 'local')
          await doc.waitForSynced(id, pending, { delivered: true });
      })
    );
    pending.throwIfAborted();
  }

  watchSetting() {
    return this.storageKey$().pipe(
      switchMap(storageKey => {
        return this.globalState.watch<ReadwiseConfig>(storageKey);
      })
    );
  }

  getSetting(): ReadwiseConfig | undefined;
  getSetting<Key extends keyof ReadwiseConfig>(
    key: Key
  ): ReadwiseConfig[Key] | undefined;
  getSetting(key?: keyof ReadwiseConfig) {
    const config = this.globalState.get<ReadwiseConfig>(this.getStorageKey());
    if (!key) return config;
    return config?.[key];
  }

  setSetting<Key extends keyof ReadwiseConfig>(
    key: Key,
    value: ReadwiseConfig[Key]
  ) {
    this.globalState.set(this.getStorageKey(), {
      ...this.getSetting(),
      [key]: value,
    });
  }

  setSettings(settings: Partial<ReadwiseConfig>) {
    this.globalState.set(this.getStorageKey(), {
      ...this.getSetting(),
      ...settings,
    });
  }
}
