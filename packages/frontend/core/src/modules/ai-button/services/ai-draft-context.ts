export interface AIDraftContext {
  snapshot?: string | null;
  combinedElementsMarkdown?: string | null;
  html?: string | null;
  docs?: string[];
  attachments?: { sourceId: string; name: string }[];
}

export interface AIDraftFileSource {
  kind: 'file';
  id: string;
  name: string;
  size: number;
  type: string;
  /** Absent when the saved bytes are gone. The user decides what happens. */
  file?: File;
}

/** Something the user added to the message by hand, in its own identity. */
export type AIDraftSource =
  | { kind: 'doc' | 'tag' | 'collection'; id: string; name: string }
  | AIDraftFileSource;

/** The same source without its bytes, as saved, exported and reviewed. */
export type AIDraftSourceRecord =
  | Exclude<AIDraftSource, AIDraftFileSource>
  | Omit<AIDraftFileSource, 'file'>;

export const DRAFT_SOURCE_LIMITS = Object.freeze({
  sources: 256,
  fileBytes: 50 * 1024 * 1024,
  typeCharacters: 1024,
});

export const DRAFT_CONTEXT_LIMITS = Object.freeze({
  textCharacters: 8 * 1024 * 1024,
  references: 256,
  identifierCharacters: 4096,
  nameCharacters: 1024,
});

export const DRAFT_CONTEXT_FIELDS = [
  'snapshot',
  'combinedElementsMarkdown',
  'html',
  'docs',
  'attachments',
] as const;

export const DRAFT_FIELDS = [
  'input',
  'quote',
  'markdown',
  'images',
  ...DRAFT_CONTEXT_FIELDS,
  'sources',
] as const;

export const emptyDraftContext = (): Required<AIDraftContext> => ({
  snapshot: null,
  combinedElementsMarkdown: null,
  html: null,
  docs: [],
  attachments: [],
});

function invalid(): never {
  throw new Error('AI draft context is invalid or exceeds supported limits');
}

function identifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > DRAFT_CONTEXT_LIMITS.identifierCharacters
  )
    invalid();
  return value;
}

export function copyDraftContext(value: unknown): AIDraftContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  const context: AIDraftContext = {};
  let characters = 0;
  for (const field of ['input', 'quote', 'markdown'] as const) {
    const text = record[field];
    if (text !== undefined) {
      if (typeof text !== 'string') invalid();
      characters += text.length;
    }
  }
  for (const field of [
    'snapshot',
    'combinedElementsMarkdown',
    'html',
  ] as const) {
    const text = record[field];
    if (text === undefined) continue;
    if (text !== null && typeof text !== 'string') invalid();
    characters += text?.length ?? 0;
    context[field] = text;
  }
  if (record.docs !== undefined) {
    if (
      !Array.isArray(record.docs) ||
      record.docs.length > DRAFT_CONTEXT_LIMITS.references
    )
      invalid();
    context.docs = Array.from(record.docs, value => {
      const docId = identifier(value);
      characters += docId.length;
      return docId;
    });
  }
  if (record.attachments !== undefined) {
    if (
      !Array.isArray(record.attachments) ||
      record.attachments.length > DRAFT_CONTEXT_LIMITS.references
    )
      invalid();
    context.attachments = Array.from(record.attachments, value => {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        invalid();
      const sourceId = identifier(value.sourceId);
      const name: unknown = value.name;
      if (
        typeof name !== 'string' ||
        name.length > DRAFT_CONTEXT_LIMITS.nameCharacters
      )
        invalid();
      characters += sourceId.length + name.length;
      return { sourceId, name };
    });
  }
  if (characters > DRAFT_CONTEXT_LIMITS.textCharacters) invalid();
  return context;
}

function copySourceRecord(value: unknown): AIDraftSourceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const { kind, name, size, type, ...record } = value as Record<
    string,
    unknown
  >;
  const id = identifier(record.id);
  if (
    typeof name !== 'string' ||
    name.length > DRAFT_CONTEXT_LIMITS.nameCharacters
  )
    invalid();
  if (kind === 'doc' || kind === 'tag' || kind === 'collection')
    return { kind, id, name };
  if (
    kind !== 'file' ||
    typeof type !== 'string' ||
    type.length > DRAFT_SOURCE_LIMITS.typeCharacters ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > DRAFT_SOURCE_LIMITS.fileBytes
  )
    invalid();
  return { kind, id, name, size, type };
}

/** Copies and checks what is known about each source, without its bytes. */
export function copyDraftSourceRecords(value: unknown): AIDraftSourceRecord[] {
  if (!Array.isArray(value) || value.length > DRAFT_SOURCE_LIMITS.sources)
    invalid();
  const sources = Array.from(value, copySourceRecord);
  if (
    new Set(sources.map(({ kind, id }) => `${kind}:${id}`)).size !==
    sources.length
  )
    invalid();
  return sources;
}

/** Copies the sources together with the files that are available. */
export function copyDraftSources(
  value: readonly AIDraftSource[]
): AIDraftSource[] {
  return copyDraftSourceRecords(value).map((source, index) => {
    const original = value[index];
    if (source.kind !== 'file' || original.kind !== 'file' || !original.file)
      return source;
    if (original.file.size !== source.size) invalid();
    return { ...source, file: original.file };
  });
}
