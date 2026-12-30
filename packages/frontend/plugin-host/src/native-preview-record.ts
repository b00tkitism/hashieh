import { z } from 'zod';

import type { AccessContext } from './access-session';
import { parse, PluginError } from './errors';
import type { Json } from './json';
import { abortable, bounded } from './lifetime';
import { previewKey } from './native-preview-target';

const text = (length: number, multiline = false) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine(
      value =>
        !!value.trim() &&
        !/[\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) &&
        !/\p{Cc}/u.test(multiline ? value.replaceAll(/[\n\r\t]/g, '') : value)
    );
const record = z
  .object({
    title: text(140),
    body: text(4096, true).optional(),
    details: z
      .array(z.object({ label: text(80), value: text(512, true) }).strict())
      .max(16)
      .optional(),
  })
  .strict();
export type RecordPreview = z.infer<typeof record>;
type Provider = (
  value: Json,
  signal: AbortSignal
) => RecordPreview | Promise<RecordPreview>;
type Registration = {
  signal: AbortSignal;
  render: (value: Json, signal: AbortSignal) => Promise<RecordPreview>;
};

/** Registrations are private to the extension context. Only an explicit
 * request for one of its own record keys can invoke a provider. */
export function previewRecords({ host, entry, check }: AccessContext) {
  const providers = new Map<string, Registration>();
  const { lifetime } = entry;
  return {
    get(key: string) {
      const provider = providers.get(key);
      if (!provider)
        throw new PluginError('not_found', 'Unknown preview provider');
      return provider;
    },
    registerRecord(raw: string, provider: Provider) {
      check('notes.read');
      const key = parse(previewKey, raw);
      if (typeof provider !== 'function' || providers.has(key))
        throw new PluginError(
          'invalid',
          'Expected a unique record preview provider'
        );
      if (providers.size >= 16)
        throw new PluginError('limit', 'Too many record preview providers');
      const access = host.grants.signal(entry, 'notes.read');
      const controller = new AbortController();
      const run = lifetime.timed('record-preview', provider);
      providers.set(key, {
        signal: controller.signal,
        async render(value, signal) {
          signal.throwIfAborted();
          const result = await bounded(
            () => abortable(signal, Promise.resolve(run(value, signal))),
            5000
          );
          signal.throwIfAborted();
          return parse<RecordPreview>(record, result);
        },
      });
      const sub = lifetime.add(() => {
        access.removeEventListener('abort', sub.dispose);
        providers.delete(key);
        controller.abort(new PluginError('closed', 'Preview provider removed'));
      }, 'record-preview');
      access.addEventListener('abort', sub.dispose, { once: true });
      if (access.aborted) sub.dispose();
      return sub;
    },
  };
}
