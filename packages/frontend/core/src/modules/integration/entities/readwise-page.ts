import { z } from 'zod';

import type { ReadwiseBook, ReadwiseResponse } from '../type';

const pageBytes = 2 * 1024 * 1024;
const maximum = 1000;
const unavailable = () => new Error('Review unavailable');
const identifier = z.union([
  z.number().int().safe().nonnegative(),
  z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,128}$/)
    .refine(id => !Object.hasOwn(Object.prototype, id)),
]);
const timestamp = z
  .string()
  .max(64)
  .refine(value => Number.isFinite(Date.parse(value)));
const source = z
  .string()
  .max(2048)
  .refine(value => {
    try {
      const url = new URL(value);
      return (
        url.origin === 'https://readwise.io' && !url.username && !url.password
      );
    } catch {
      return false;
    }
  });
const row = z.object({
  id: identifier,
  book_id: identifier,
  text: z.string().min(1).max(65536),
  note: z
    .string()
    .max(65536)
    .nullish()
    .transform(note => note ?? null),
  created_at: timestamp,
  updated_at: timestamp,
  readwise_url: source,
  is_deleted: z.literal(false).default(false),
  is_discard: z.literal(false).default(false),
});
const book = z.object({
  user_book_id: identifier,
  title: z.string().min(1).max(512),
  author: z
    .string()
    .max(512)
    .nullish()
    .transform(author => author ?? ''),
  is_deleted: z.literal(false).default(false),
});
const page = z.object({
  nextPageCursor: z
    .union([z.number().int().safe().nonnegative(), z.string().min(1).max(2048)])
    .nullish(),
  results: z.array(z.unknown()).max(maximum),
});

export function reviewBudget() {
  return {
    bytes: 8 * 1024 * 1024,
    books: maximum,
    highlights: maximum,
    seen: new Set<string>(),
    titles: new Map<string, { title: string; author: string }>(),
  };
}

export async function reviewPage(
  response: Response,
  budget: ReturnType<typeof reviewBudget>,
  signal: AbortSignal
): Promise<ReadwiseResponse> {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  let remaining = Math.min(budget.bytes, pageBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  const stop = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (
      !response.ok ||
      Number(response.headers.get('content-length')) > remaining
    )
      throw unavailable();
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      remaining -= value.byteLength;
      budget.bytes -= value.byteLength;
      if (remaining < 0) throw unavailable();
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
  const input = page.parse(JSON.parse(json));
  budget.books -= input.results.length;
  if (budget.books < 0) throw unavailable();
  const results: ReadwiseBook[] = [];
  for (const entry of input.results) {
    if (!entry || typeof entry !== 'object') throw unavailable();
    if ('is_deleted' in entry && entry.is_deleted === true) continue;
    if (!('highlights' in entry) || !Array.isArray(entry.highlights))
      throw unavailable();
    budget.highlights -= entry.highlights.length;
    if (budget.highlights < 0) throw unavailable();
    const meta = book.parse(entry);
    const key = String(meta.user_book_id);
    const known = budget.titles.get(key);
    if (known && (known.title !== meta.title || known.author !== meta.author))
      throw unavailable();
    budget.titles.set(key, { title: meta.title, author: meta.author });
    const highlights: ReadwiseBook['highlights'] = [];
    for (const candidate of entry.highlights) {
      if (candidate?.is_deleted === true || candidate?.is_discard === true)
        continue;
      const item = row.parse(candidate);
      const id = String(item.id);
      if (
        String(item.book_id) !== String(meta.user_book_id) ||
        budget.seen.has(id)
      )
        throw unavailable();
      budget.seen.add(id);
      highlights.push(item);
    }
    if (highlights.length) results.push({ ...meta, highlights });
  }
  return {
    count: results.length,
    results,
    nextPageCursor: input.nextPageCursor ?? null,
  };
}
