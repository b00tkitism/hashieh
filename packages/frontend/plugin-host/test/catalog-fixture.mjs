import { createHash } from 'node:crypto';

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function catalogEntry(id, contents) {
  const files = Object.fromEntries(
    Object.entries(contents).map(([file, bytes]) => [file, digest(bytes)])
  );
  return { id, files };
}

// Model a returning user who previously approved these exact fixture files.
export function savedApproval(origin, { id, files }) {
  const base = `${origin}/plugins/${id}/`;
  const entries = Object.keys(files)
    .sort()
    .map(key => [key, files[key]]);
  return `sha256:${digest(JSON.stringify([base, entries]))}`;
}
