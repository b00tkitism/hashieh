import { compare, gt } from 'semver';

import type { Manifest } from './manifest';

/**
 * The changelog as plain text, newest release first. With `since`, list only
 * the releases after that version. A changelog written as one string has no
 * versions, so it is always returned whole.
 */
export function changelogText(
  { changelog }: Pick<Manifest, 'changelog'>,
  since?: string
) {
  if (typeof changelog !== 'object') {
    return changelog ?? '';
  }
  return changelog
    .filter(({ version }) => !since || gt(version, since))
    .sort((a, b) => compare(b.version, a.version))
    .map(({ version, date, notes, breaking }) => {
      const heading = date ? `${version} (${date})` : version;
      return `${heading}: ${breaking ? 'Breaking. ' : ''}${notes}`;
    })
    .join('\n');
}
