import { type IDBPDatabase, openDB } from 'idb';

import { AutoReconnectConnection } from '../../connection';
import type { SpaceType } from '../../utils/universal-id';
import { removedData } from './removed-data';
import { type DocStorageSchema, migrator } from './schema';

export interface IDBConnectionOptions {
  flavour: string;
  type: SpaceType;
  id: string;
}

export class IDBConnection extends AutoReconnectConnection<{
  db: IDBPDatabase<DocStorageSchema>;
  channel: BroadcastChannel;
}> {
  readonly dbName = `${this.opts.flavour}:${this.opts.type}:${this.opts.id}`;

  override get shareId() {
    return `idb(${migrator.version}):${this.dbName}`;
  }

  constructor(private readonly opts: IDBConnectionOptions) {
    super();
  }

  /** Whether it was open, and had notes, since the first page opened it. */
  private wasOpen = false;
  hasNotes = false;
  private keptBefore = 0;

  override async doConnect(signal?: AbortSignal) {
    let db = await this.open();
    if (!db) {
      if (this.keptBefore === removedData.kept) {
        this.stopTimeout();
        await removedData.ask(this, signal);
      }
      db = await this.open(true);
    }
    if (!signal?.aborted) removedData.settle(this);

    return {
      db,
      channel: new BroadcastChannel('idb:' + this.dbName),
    };
  }

  private open(anyway: true): Promise<IDBPDatabase<DocStorageSchema>>;
  /** Undefined if the browser has removed it. */
  private open(): Promise<IDBPDatabase<DocStorageSchema> | undefined>;
  private async open(anyway = false) {
    const canBeRemoved = this.wasOpen && !anyway && removedData.canAsk;
    // Creating it to find out, and undoing that, would leave Chromium unable to
    // open any database of this site as long as this worker runs.
    if (canBeRemoved && !(await this.exists())) return undefined;
    // indexeddb will responsible for version control, so the db.version always match migrator.version
    const db = await openDB<DocStorageSchema>(this.dbName, migrator.version, {
      upgrade: migrator.migrate,
    });
    db.addEventListener('versionchange', this.handleVersionChange);
    db.addEventListener('close', this.handleClose);
    const hasNotes = (await db.count('clocks')) > 0;
    if (canBeRemoved && this.hasNotes && !hasNotes) {
      this.close(db);
      return undefined;
    }
    this.wasOpen = true;
    this.hasNotes ||= hasNotes;
    return db;
  }

  private async exists() {
    const databases = await indexedDB.databases();
    return databases.some(({ name }) => name === this.dbName);
  }

  private close(db: IDBPDatabase<DocStorageSchema>) {
    db.removeEventListener('versionchange', this.handleVersionChange);
    db.removeEventListener('close', this.handleClose);
    db.close();
  }

  override disconnect(force?: boolean) {
    super.disconnect(force);
    if (this.status === 'closed') {
      this.wasOpen = this.hasNotes = false;
      removedData.settle(this);
    }
  }

  override doDisconnect(db: {
    db: IDBPDatabase<DocStorageSchema>;
    channel: BroadcastChannel;
  }) {
    db.channel.close();
    this.close(db.db);
  }

  /**
   * The browser has closed the database, for example because of an error on the
   * disk, because its data was cleared, or because iOS ended its process.
   * Nothing could be stored until the next reload if it was not opened again.
   * If its notes are gone then, `removedData` asks what to do.
   */
  handleClose = () => {
    this.keptBefore = removedData.kept;
    removedData.check(this);
    this.error = new Error('The browser closed the database');
  };

  /** Pages wait for the first attempt to learn whether their notes are gone. */
  protected override getRetryDelay(retryCount: number) {
    return retryCount ? super.getRetryDelay(retryCount - 1) : 100;
  }

  handleVersionChange = (e: IDBVersionChangeEvent) => {
    if (e.newVersion !== migrator.version) {
      this.keptBefore = removedData.kept;
      this.error = new Error(
        'Database version mismatch, expected ' +
          migrator.version +
          ' but got ' +
          e.newVersion
      );
    }
  };
}
