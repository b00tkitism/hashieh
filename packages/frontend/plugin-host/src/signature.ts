/**
 * Publisher signatures. A publisher puts an Ed25519 public key into the
 * manifest (`publisherKey`) and signs the file list of each release with
 * `hashieh-plugin sign`. The signature ties a new release to the holder of the
 * key that signed the approved one. It says nothing about who that is in the
 * real world, so the UI must never present it as a proof of identity.
 *
 * The signed bytes are the UTF-8 form of
 * `JSON.stringify(['affine-plugin-signature', 1, id, version, files])`, where
 * `files` is the list of `[path, sha256]` pairs sorted by path. Keep this equal
 * to `signedMessage` in the CLI's catalog.mjs.
 */

export type Publisher = {
  /** The raw 32-byte public key in base64, as the manifest has it. */
  key: string;
  /** False if this device cannot check Ed25519 signatures. */
  verified: boolean;
};

export function signedMessage(
  id: string,
  version: string,
  files: Record<string, string>
) {
  const sorted = Object.keys(files)
    .sort()
    .map(file => [file, files[file]]);
  return new TextEncoder().encode(
    JSON.stringify(['affine-plugin-signature', 1, id, version, sorted])
  );
}

function decode(value: string, length: number) {
  const text = atob(value);
  if (text.length !== length) {
    throw new Error('Unexpected length');
  }
  return Uint8Array.from(text, char => char.charCodeAt(0));
}

/**
 * Who signed these files. Undefined if the release is not signed. Throws if it
 * carries a signature that does not match, which no honest server produces.
 */
export async function checkSignature(
  {
    id,
    version,
    publisherKey,
  }: { id: string; version: string; publisherKey?: string },
  files: Record<string, string>,
  signature: unknown
): Promise<Publisher | undefined> {
  // A key without a signature promises nothing, as in development builds.
  if (signature === undefined) {
    return;
  }
  const invalid = () =>
    new Error(`Publisher signature of ${id} does not match its files`);
  if (!publisherKey || typeof signature !== 'string') {
    throw invalid();
  }
  let bytes: Uint8Array<ArrayBuffer>;
  let raw: Uint8Array<ArrayBuffer>;
  try {
    bytes = decode(signature, 64);
    raw = decode(publisherKey, 32);
  } catch {
    throw invalid();
  }
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', raw, 'Ed25519', false, [
      'verify',
    ]);
  } catch (error) {
    // Older web views have no Ed25519. Anything else is a broken key.
    if (error instanceof Error && error.name === 'DataError') {
      throw invalid();
    }
    console.warn(error);
    return { key: publisherKey, verified: false };
  }
  const message = signedMessage(id, version, files);
  if (!(await crypto.subtle.verify('Ed25519', key, bytes, message))) {
    throw invalid();
  }
  return { key: publisherKey, verified: true };
}

/**
 * How a release relates to the key that this account remembers for the plugin.
 * - `first`: signed, and no key is remembered yet.
 * - `same`: signed with the remembered key.
 * - `changed`: signed with another key.
 * - `unsigned`: not signed, although the approved release was.
 * - `unchecked`: signed, but this device cannot check signatures.
 */
export type PublisherStatus =
  | 'first'
  | 'same'
  | 'changed'
  | 'unsigned'
  | 'unchecked';

export function publisherStatus(
  remembered: string | null | undefined,
  publisher: Publisher | undefined
): PublisherStatus | undefined {
  if (!publisher) {
    return remembered ? 'unsigned' : undefined;
  }
  if (remembered && publisher.key !== remembered) {
    return 'changed';
  }
  if (!publisher.verified) {
    return 'unchecked';
  }
  return remembered ? 'same' : 'first';
}

export type PublisherProblem = 'changed' | 'unsigned' | 'unchecked';

const reasons: Record<PublisherProblem, string> = {
  changed:
    'It is signed with another publisher key than the version you approved',
  unsigned: 'It is not signed, although the version you approved was',
  unchecked:
    'This device cannot check its signature, although it checked the version you approved',
};

/** Why a new release must not replace the approved one, if it must not. */
export function publisherProblem(
  remembered: string | null | undefined,
  publisher: Publisher | undefined
): { kind: PublisherProblem; reason: string } | undefined {
  const status = remembered
    ? publisherStatus(remembered, publisher)
    : undefined;
  return status && status !== 'same' && status !== 'first'
    ? { kind: status, reason: reasons[status] }
    : undefined;
}

/** A short form of a key that people can compare. */
export async function keyFingerprint(key: string) {
  const bytes = await crypto.subtle.digest('SHA-256', decode(key, 32));
  return Array.from(new Uint8Array(bytes).slice(0, 10), byte =>
    byte.toString(16).padStart(2, '0')
  )
    .join('')
    .replace(/(.{4})(?=.)/g, '$1 ');
}

/** The account's storage key for the remembered publisher of a plugin. */
export const publisherStorageKey = (id: string) => `publisher:${id}`;
