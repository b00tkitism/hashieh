import { I18n } from '@affine/i18n';
import { z } from 'zod';

import { PluginError, storageError } from './errors';
import { isolatedScalar, type IsolatedValue } from './isolated-contract';
import type { IsolatedPrincipal } from './isolated-package';
import { database, read, transact } from './local-database';

// A reserved string outside the array-keyed collection namespace. No caller
// can name existing in-page values, settings, credentials or other releases.
const key = 'host:isolated:v1';
const revision = z
  .object({
    packageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    revision: z.string().uuid(),
    fields: z
      .array(
        z
          .object({
            key: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
            value: isolatedScalar,
          })
          .strict()
      )
      .max(16),
  })
  .strict();
const stored = z.array(revision).max(16);
const changed = () =>
  new PluginError('stale', I18n['com.affine.plugins.isolated.changed']());
const quota = () => new PluginError('quota', 'Isolated storage is full');
type Context = {
  principal: IsolatedPrincipal;
  account: string;
  signal: AbortSignal;
  check: () => void;
};
type Update = { key: string; value: IsolatedValue; revision: string | null };

export async function isolatedStorage(
  { principal, account, signal, check }: Context,
  update?: Update
) {
  const { packageDigest, extensionId } = principal;
  let abort: (() => void) | undefined;
  const interrupt = () => abort?.();
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    check();
    const result = await transact(
      database(account, extensionId),
      update ? 'readwrite' : 'readonly',
      async store => {
        const raw = await read<unknown>(store.get(key));
        check();
        const parsed = stored.safeParse(raw === undefined ? [] : raw);
        if (!parsed.success) throw changed();
        const ledger = parsed.data;
        if (
          new Set(ledger.map(item => item.packageDigest)).size !== ledger.length
        )
          throw changed();
        const row = ledger.find(item => item.packageDigest === packageDigest);
        const values = new Map(
          row?.fields.map(item => [item.key, item.value] as const)
        );
        if (values.size !== (row?.fields.length ?? 0)) throw changed();
        const previous = row?.revision ?? null;
        if (update) {
          if (update.revision !== previous) throw changed();
          if (!row && ledger.length >= 16) throw quota();
          values.set(update.key, update.value);
          if (values.size > 16) throw quota();
          const next = revision.parse({
            packageDigest,
            revision: crypto.randomUUID(),
            fields: [...values].map(([key, value]) => ({ key, value })),
          });
          if (row) Object.assign(row, next);
          else ledger.push(next);
          check();
          await read(store.put(ledger, key));
          check();
        }
        return { revision: previous, values };
      },
      {
        ready: () => !signal.aborted,
        started: stop => {
          abort = stop;
          if (signal.aborted) stop();
        },
      }
    );
    if (!result) throw changed();
    return result.value;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PluginError) throw error;
    throw storageError(error);
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}
