import type {
  AIDraftGlobal,
  AIDraftSnapshot,
  AIDraftState,
  CacheFile,
} from './ai-draft';
import { withDraftAbort } from './ai-draft-async';
import {
  type AIDraftContext,
  copyDraftContext,
  DRAFT_CONTEXT_LIMITS,
} from './ai-draft-context';

export const DRAFT_RECOVERY_LIMITS = Object.freeze({
  fileBytes: 64 * 1024 * 1024,
  imageBytes: 32 * 1024 * 1024,
  textCharacters: DRAFT_CONTEXT_LIMITS.textCharacters,
  images: 64,
});

export interface DraftRecoveryImage {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly missing: boolean;
}

export interface DraftRecoverySummary extends Pick<
  AIDraftContext,
  'snapshot' | 'combinedElementsMarkdown' | 'html'
> {
  readonly input: string;
  readonly quote: string;
  readonly markdown: string;
  readonly images: readonly DraftRecoveryImage[];
  readonly docs?: readonly string[];
  readonly attachments?: readonly Readonly<{
    sourceId: string;
    name: string;
  }>[];
}

export interface DraftRecoveryReview {
  readonly before: DraftRecoverySummary;
  readonly after: DraftRecoverySummary;
}

function invalid(): never {
  throw new Error(
    'AI draft recovery file is invalid or exceeds supported limits'
  );
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function validImageSize(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= DRAFT_RECOVERY_LIMITS.imageBytes
  );
}

function metadata(value: unknown): CacheFile {
  const record = object(value);
  if (
    typeof record.name !== 'string' ||
    record.name.length > 1024 ||
    typeof record.type !== 'string' ||
    record.type.length > 128 ||
    (record.type !== '' && !/^image\/[a-z0-9.+-]+$/i.test(record.type)) ||
    !validImageSize(record.size) ||
    typeof record.cacheKey !== 'string' ||
    record.cacheKey.length > 4096
  )
    invalid();
  return {
    name: record.name,
    size: record.size,
    type: record.type,
    cacheKey: record.cacheKey,
  };
}

function text(value: unknown) {
  const record = object(value);
  const values = [record.input, record.quote, record.markdown];
  if (
    !values.every(value => typeof value === 'string') ||
    values.reduce((total, value) => total + (value as string).length, 0) >
      DRAFT_RECOVERY_LIMITS.textCharacters
  )
    invalid();
  return {
    ...copyDraftContext(record),
    input: record.input as string,
    quote: record.quote as string,
    markdown: record.markdown as string,
  };
}

export function encodeDraftBytes(bytes: ArrayBuffer) {
  const values = new Uint8Array(bytes);
  let binary = '';
  for (let offset = 0; offset < values.length; offset += 32768) {
    binary += String.fromCharCode(...values.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

export async function exportDraftRecovery(
  state: AIDraftState,
  missing: readonly CacheFile[],
  signal: AbortSignal
): Promise<Blob> {
  signal.throwIfAborted();
  const fields = text(state);
  const images = [...state.images];
  const missingImages = missing.map(image => ({ ...image }));
  if (images.length + missingImages.length > DRAFT_RECOVERY_LIMITS.images)
    invalid();
  let bytes = 0;
  const attachments = [];
  for (const [index, file] of images.entries()) {
    bytes += file.size;
    if (bytes > DRAFT_RECOVERY_LIMITS.imageBytes) invalid();
    const image = metadata({
      name: file.name,
      size: file.size,
      type: file.type,
      cacheKey: `recovery:${index}`,
    });
    let data: ArrayBuffer | undefined;
    try {
      data = await withDraftAbort(file.arrayBuffer(), signal);
    } catch {
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    const encoded =
      data && data.byteLength === file.size ? encodeDraftBytes(data) : null;
    attachments.push({
      ...image,
      data: encoded,
      missing: encoded === null,
    });
  }
  for (const image of missingImages) {
    attachments.push({
      ...metadata({ ...image, cacheKey: `recovery:${attachments.length}` }),
      data: null,
      missing: true,
    });
  }
  signal.throwIfAborted();
  const draft: AIDraftGlobal = {
    ...fields,
    images: attachments.map(
      ({ data: _data, missing: _missing, ...image }) => image
    ),
  };
  const blob = new Blob(
    [
      JSON.stringify({
        format: 'affine-ai-draft-recovery',
        version: 2,
        owner: null,
        draft,
        attachments,
      }),
    ],
    { type: 'application/json' }
  );
  if (blob.size > DRAFT_RECOVERY_LIMITS.fileBytes) invalid();
  return blob;
}

export async function parseDraftRecovery(
  file: Blob,
  signal: AbortSignal
): Promise<AIDraftSnapshot> {
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > DRAFT_RECOVERY_LIMITS.fileBytes
  )
    invalid();
  const contents = await withDraftAbort(file.arrayBuffer(), signal);
  signal.throwIfAborted();
  if (contents.byteLength !== file.size) invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(contents)
    );
  } catch {
    invalid();
  }
  const envelope = object(parsed);
  if (
    envelope.format !== 'affine-ai-draft-recovery' ||
    (envelope.version !== 1 && envelope.version !== 2) ||
    envelope.owner !== null
  )
    invalid();
  const draft = object(envelope.draft);
  const fields = text(draft);
  if (
    !Array.isArray(draft.images) ||
    !Array.isArray(envelope.attachments) ||
    draft.images.length > DRAFT_RECOVERY_LIMITS.images ||
    draft.images.length !== envelope.attachments.length
  )
    invalid();
  const images: File[] = [];
  const missingImages: CacheFile[] = [];
  let totalBytes = 0;
  for (const [index, value] of draft.images.entries()) {
    signal.throwIfAborted();
    const image = metadata(value);
    const attachment = object(envelope.attachments[index]);
    const attachmentImage = metadata(attachment);
    if (JSON.stringify(image) !== JSON.stringify(attachmentImage)) invalid();
    if (attachment.missing === true && attachment.data === null) {
      missingImages.push(image);
      continue;
    }
    if (
      attachment.missing !== false ||
      typeof attachment.data !== 'string' ||
      attachment.data.length !== Math.ceil(image.size / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(attachment.data)
    )
      invalid();
    totalBytes += image.size;
    if (totalBytes > DRAFT_RECOVERY_LIMITS.imageBytes) invalid();
    let binary: string;
    try {
      binary = atob(attachment.data);
    } catch {
      invalid();
    }
    if (binary.length !== image.size || btoa(binary) !== attachment.data)
      invalid();
    const bytes = new Uint8Array(binary.length);
    for (let offset = 0; offset < binary.length; offset++)
      bytes[offset] = binary.charCodeAt(offset);
    images.push(new File([bytes], image.name, { type: image.type }));
  }
  signal.throwIfAborted();
  return { ...fields, images, missingImages };
}

export function summarizeDraftRecovery(
  state: Pick<AIDraftSnapshot, 'input' | 'quote' | 'markdown'> & AIDraftContext,
  images: readonly DraftRecoveryImage[]
): DraftRecoverySummary {
  const context = copyDraftContext(state);
  return Object.freeze({
    ...context,
    ...(context.docs ? { docs: Object.freeze(context.docs) } : {}),
    ...(context.attachments
      ? {
          attachments: Object.freeze(
            context.attachments.map(attachment => Object.freeze(attachment))
          ),
        }
      : {}),
    input: state.input,
    quote: state.quote,
    markdown: state.markdown,
    images: Object.freeze(
      images.map(image =>
        Object.freeze({
          name: image.name,
          size: image.size,
          type: image.type,
          missing: image.missing,
        })
      )
    ),
  });
}
