import type { Transaction } from 'yjs';

import type { BlockAccess } from './block-access';
import type { CellPermissions } from './database-cells-version';
import {
  change,
  type Details,
  index,
  unsupported,
} from './database-changes-index';
import { collect } from './database-changes-transaction';
import { PluginError } from './errors';
import { invoke } from './lifetime';
import { causeOf } from './observe';

const kind = 'event:doc.database.details';
const closed = () => new PluginError('closed', 'Database subscription closed');

export function databaseChanges(
  access: BlockAccess,
  database: string,
  permissions?: CellPermissions
) {
  return {
    onDidChangeDetails(callback: (event: Details) => void) {
      if (typeof callback !== 'function')
        throw new PluginError('invalid', 'Expected a database change listener');
      if (!permissions?.events) throw unsupported();
      const { events, lifetime, session, check, watchGrants } = permissions;
      const { binding, workspace, docId, plugin, scope } = events;
      const { blocks } = access;
      const doc = blocks.doc;
      const valid = () => {
        lifetime.assertActive();
        check('notes.read');
        access.guard();
        if (
          session.aborted ||
          binding.workspace !== workspace ||
          workspace.docCollection.docs.get(docId)?.spaceDoc !== doc
        )
          throw closed();
        if (workspace.openOptions?.isSharedMode)
          throw new PluginError(
            'permission_denied',
            'Published pages cannot be observed'
          );
      };
      valid();
      // A rolled-back write intentionally emits no Yjs events. Never
      // retain the transient membership of a transaction as our baseline.
      if (doc?._transaction)
        throw new PluginError(
          'invalid',
          'Subscribe outside the document transaction'
        );
      const block = blocks.get(database);
      if (
        !doc ||
        !block ||
        block.get('sys:flavour') !== 'affine:database' ||
        block.get('sys:id') !== database ||
        !access.isReachable(database)
      )
        throw unsupported();
      const state = index(block);
      const pending = new WeakMap<Transaction, Details>();
      const notify = lifetime.timed(kind, callback);
      let active = true;
      const stops: Array<() => void> = [];
      const token = scope(() => {
        active = false;
        for (const stop of stops.splice(0)) stop();
      }, kind);
      // A watch can end synchronously, including before its teardown has
      // been returned. Never leave a partial subscription running.
      const track = (stop: (() => void) | undefined) => {
        if (!stop) return;
        if (active) stops.push(stop);
        else stop();
      };
      const close = () => token.dispose();
      const allowed = () => {
        if (!active) return false;
        try {
          valid();
          return active;
        } catch {
          close();
          return false;
        }
      };
      const send = (details: Details) => {
        if (!allowed()) return;
        if (details.reload) close();
        // Timings already record extension failures. Do not let a listener
        // throw through another user's Yjs transaction.
        invoke(
          () => notify(details),
          'Database change listener failed',
          () => {}
        );
      };
      const collectPaths: Parameters<typeof blocks.observeDeep>[0] = (
        events,
        txn
      ) => {
        if (!active) return;
        const cause = causeOf(txn);
        const details = change(cause, docId, database, plugin);
        try {
          const now = blocks.get(database);
          if (!now || !access.isReachable(database)) details.reload = 'removed';
          else if (
            now !== block ||
            now.get('sys:flavour') !== 'affine:database' ||
            now.get('sys:id') !== database
          )
            details.reload = 'replaced';
          else if (!collect(state, events, txn, details)) return;
          pending.set(txn, details);
        } catch (error) {
          const reason =
            error instanceof PluginError && error.code === 'limit'
              ? 'limit'
              : 'unknown';
          pending.set(txn, change(cause, docId, database, plugin, reason));
        }
      };
      // Finish collecting addresses for all deep listeners before any
      // extension callback can issue a follow-up write to this database.
      const deliver = (txn: Transaction) => {
        const details = pending.get(txn);
        if (!details) return;
        pending.delete(txn);
        send(details);
      };
      try {
        session.addEventListener('abort', close, { once: true });
        track(() => session.removeEventListener('abort', close));
        track(watchGrants?.(allowed));
        track(binding.organisation?.(workspace).access.watchAccount(close));
        let prior = binding.access?.known(workspace, docId).read;
        track(
          binding.accessChanged.subscribe(() => {
            const read = binding.access?.known(workspace, docId).read;
            if (
              read === 'denied' ||
              (prior === 'allowed' && read !== 'allowed')
            )
              close();
            prior = read;
          })
        );
        track(binding.access?.watch(docId));
        track(
          binding.changes.subscribe(event => {
            if (event.docId !== docId || !active) return;
            if (
              ['access', 'trashed', 'deleted', 'replaced'].includes(event.kind)
            )
              close();
            if (
              event.kind === 'content' &&
              !event.added.length &&
              !event.changed.length &&
              !event.removed.length
            ) {
              const { source, origin } = event;
              send(
                change(
                  { source, ...(origin && { origin }) },
                  docId,
                  database,
                  plugin,
                  'unknown'
                )
              );
            }
          })
        );
        if (!allowed()) throw closed();
        blocks.observeDeep(collectPaths);
        track(() => blocks.unobserveDeep(collectPaths));
        doc.on('afterTransaction', deliver);
        track(() => doc.off('afterTransaction', deliver));
        return token;
      } catch (error) {
        close();
        throw error;
      }
    },
  };
}
