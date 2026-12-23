import type {
  AIDraftGlobal,
  AIDraftSnapshot,
  AIDraftState,
  CacheFile,
} from './ai-draft';
import { withDraftAbort } from './ai-draft-async';
import {
  type AIDraftContext,
  type AIDraftFileSource,
  type AIDraftSource,
  copyDraftContext,
  copyDraftSourceRecords,
  copyDraftSources,
  DRAFT_CONTEXT_LIMITS,
} from './ai-draft-context';

export const DRAFT_RECOVERY_LIMITS = Object.freeze({
  fileBytes: 64 * 1024 * 1024,
  /** Contents of images and selected files together. */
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

export interface DraftRecoverySource {
  readonly kind: AIDraftSource['kind'];
  readonly name: string;
  /** Identifies a document, tag or collection. Files have none to compare. */
  readonly id?: string;
  readonly size?: number;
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
  readonly sources?: readonly DraftRecoverySource[];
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
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Only describes the image. Its bytes count towards the limit elsewhere. */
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

/** Null when the bytes cannot be read anymore. */
async function encodeFile(file: File, signal: AbortSignal) {
  let data: ArrayBuffer | undefined;
  try {
    data = await withDraftAbort(file.arrayBuffer(), signal);
  } catch {
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  return data && data.byteLength === file.size ? encodeDraftBytes(data) : null;
}

function decodeFile(data: unknown, size: number) {
  if (
    typeof data !== 'string' ||
    data.length !== Math.ceil(size / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data)
  )
    invalid();
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    invalid();
  }
  if (binary.length !== size || btoa(binary) !== data) invalid();
  const bytes = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset++)
    bytes[offset] = binary.charCodeAt(offset);
  return bytes;
}

/**
 * The text must fit. Images and selected files share one limit, images first.
 * What does not fit is included by name only, if the caller can tell the user;
 * otherwise nothing is exported.
 */
export async function exportDraftRecovery(
  state: AIDraftState,
  missing: readonly CacheFile[],
  signal: AbortSignal,
  onOmitted?: (names: string[]) => void
): Promise<Blob> {
  signal.throwIfAborted();
  const fields = text(state);
  const images = [...state.images];
  const sources = copyDraftSources(state.sources ?? []);
  const missingImages = missing.map(image => ({ ...image }));
  if (images.length + missingImages.length > DRAFT_RECOVERY_LIMITS.images)
    invalid();
  let bytes = 0;
  const omitted: string[] = [];
  /** Null when only the name of the file can be included. */
  const include = async (file: File) => {
    if (bytes + file.size > DRAFT_RECOVERY_LIMITS.imageBytes) {
      if (!onOmitted) invalid();
      omitted.push(file.name);
      return null;
    }
    const data = await encodeFile(file, signal);
    if (data !== null) bytes += file.size;
    return data;
  };
  const attachments = [];
  for (const [index, file] of images.entries()) {
    const image = metadata({
      name: file.name,
      size: file.size,
      type: file.type,
      cacheKey: `recovery:${index}`,
    });
    const encoded = await include(file);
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
  const exportedSources = [];
  for (const source of sources) {
    if (source.kind !== 'file') {
      exportedSources.push(source);
      continue;
    }
    const { file, id: _id, ...record } = source;
    const data = file ? await include(file) : null;
    exportedSources.push({ ...record, data, missing: data === null });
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
        // Clients that would drop the sources without a word reject version 3.
        version: exportedSources.length ? 3 : 2,
        owner: null,
        draft,
        attachments,
        ...(exportedSources.length ? { sources: exportedSources } : {}),
      }),
    ],
    { type: 'application/json' }
  );
  if (blob.size > DRAFT_RECOVERY_LIMITS.fileBytes) invalid();
  if (omitted.length) onOmitted?.(omitted);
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
    (envelope.version !== 1 &&
      envelope.version !== 2 &&
      envelope.version !== 3) ||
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
    if (attachment.missing !== false) invalid();
    totalBytes += image.size;
    if (totalBytes > DRAFT_RECOVERY_LIMITS.imageBytes) invalid();
    images.push(
      new File([decodeFile(attachment.data, image.size)], image.name, {
        type: image.type,
      })
    );
  }
  const sources: AIDraftSource[] = [];
  if (envelope.version === 3) {
    if (!Array.isArray(envelope.sources)) invalid();
    // A saved id belongs to one draft, so recovered files get their own.
    const values = envelope.sources.map(object).map(value => ({
      ...value,
      id: value.kind === 'file' ? crypto.randomUUID() : value.id,
    }));
    for (const [index, source] of copyDraftSourceRecords(values).entries()) {
      signal.throwIfAborted();
      if (source.kind !== 'file') {
        sources.push(source);
        continue;
      }
      const { data, missing } = object(envelope.sources[index]);
      if (missing === true && data === null) {
        sources.push(source);
        continue;
      }
      if (missing !== false) invalid();
      totalBytes += source.size;
      if (totalBytes > DRAFT_RECOVERY_LIMITS.imageBytes) invalid();
      const { name, size, type } = source;
      const recovered: AIDraftFileSource = {
        ...source,
        file: new File([decodeFile(data, size)], name, { type }),
      };
      sources.push(recovered);
    }
  }
  signal.throwIfAborted();
  return {
    ...fields,
    images,
    missingImages,
    ...(sources.length ? { sources } : {}),
  };
}

export function summarizeDraftSources(
  sources: readonly AIDraftSource[] = []
): DraftRecoverySource[] {
  return sources.map(source =>
    source.kind === 'file'
      ? {
          kind: source.kind,
          name: source.name,
          size: source.size,
          missing: !source.file,
        }
      : {
          kind: source.kind,
          name: source.name,
          id: source.id,
          missing: false,
        }
  );
}

export function summarizeDraftRecovery(
  state: Pick<AIDraftSnapshot, 'input' | 'quote' | 'markdown'> & AIDraftContext,
  images: readonly DraftRecoveryImage[],
  sources: readonly DraftRecoverySource[] = []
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
    ...(sources.length
      ? {
          sources: Object.freeze(
            sources.map(source => Object.freeze({ ...source }))
          ),
        }
      : {}),
  });
}
