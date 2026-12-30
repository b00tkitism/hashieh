import { I18n } from '@affine/i18n';
import { z } from 'zod';

import { PluginError } from './errors';
import { type IsolatedCommand, isolatedScalar } from './isolated-contract';
import {
  type IsolatedBridgeValues,
  type IsolatedInbound,
  isolatedReads,
  type IsolatedResult,
} from './isolated-evaluate';
import { abortable } from './lifetime';

export const unavailable = () =>
  new PluginError(
    'unavailable',
    I18n['com.affine.plugins.isolated.unavailable']()
  );
const invalid = () => new PluginError('invalid', 'Invalid isolated execution');
const read = z
  .object({
    kind: z.literal('read'),
    request: z
      .object({
        features: z.array(z.string().max(64)).max(16),
        keys: z.array(z.string().max(32)).max(16),
        platform: z.boolean(),
      })
      .strict(),
  })
  .strict();
const reviewed = z
  .object({
    kind: z.literal('review'),
    result: z
      .object({ output: isolatedScalar, save: isolatedScalar.optional() })
      .strict(),
  })
  .strict();

async function create(signal: AbortSignal) {
  try {
    const { createIsolatedWorker } =
      await import('../../core/src/blocksuite/isolated-worker');
    signal.throwIfAborted();
    return createIsolatedWorker();
  } catch {
    throw unavailable();
  }
}

/** Exactly two host-bound messages. No arbitrary dispatch, transferred ports,
 * worker-selected inputs, returned identity or persistent worker state. */
export async function evaluateCommand(
  command: IsolatedCommand,
  values: IsolatedBridgeValues,
  signal: AbortSignal,
  check: () => void,
  factory?: () => Worker
) {
  check();
  let worker: Worker;
  try {
    worker = factory ? factory() : await create(signal);
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
  try {
    check();
    let sent = false;
    const pending = Promise.withResolvers<IsolatedResult>();
    const send = (message: IsolatedInbound) => worker.postMessage(message);
    worker.onmessage = ({ data, ports }: MessageEvent<unknown>) => {
      try {
        check();
        if (ports?.length) throw invalid();
        if (!sent) {
          const parsed = read.safeParse(data);
          if (
            !parsed.success ||
            JSON.stringify(parsed.data.request) !==
              JSON.stringify(isolatedReads(command))
          )
            throw invalid();
          sent = true;
          send({ kind: 'values', values });
          return;
        }
        const parsed = reviewed.safeParse(data);
        if (
          !parsed.success ||
          (parsed.data.result.save !== undefined) !== !!command.save
        )
          throw invalid();
        pending.resolve(parsed.data.result);
      } catch (error) {
        pending.reject(error);
      }
    };
    worker.onerror = event => {
      event.preventDefault();
      pending.reject(unavailable());
    };
    worker.onmessageerror = () => pending.reject(unavailable());
    send({ kind: 'evaluate', command });
    return await abortable(signal, pending.promise);
  } finally {
    worker.terminate();
  }
}
