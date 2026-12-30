import { PluginError } from './errors';
import { identifier } from './manifest';

export type ViewParams = Record<string, string>;
export type ViewRoute = {
  path?: readonly string[];
  params?: ViewParams;
};

const prefix = 'p.';
const maxQuery = 4000;
const maxPath = 2048;

const invalid = () => new PluginError('invalid', 'Invalid view address');
const limit = () =>
  new PluginError('limit', 'Keep the data in storage and pass its key.');

function text(value: unknown): value is string {
  return typeof value === 'string' && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function query(params: ViewParams) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (!key || !text(key) || !text(value)) throw invalid();
    search.set(prefix + key, value);
  }
  const encoded = search.toString();
  if (encoded.length > maxQuery) throw limit();
  return encoded;
}

// Plain objects can come from the SDK test kit's separate realm.
export function checkMap(
  value: unknown
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype && Object.getPrototypeOf(prototype) !== null) throw invalid();
}

export function checkParams(params: unknown = {}): ViewParams {
  checkMap(params);
  const copy = { ...params } as ViewParams;
  query(copy);
  return copy;
}

export function checkPath(input: unknown = []): string[] {
  if (!Array.isArray(input)) throw invalid();
  if (input.length > 8) throw limit();
  const path: string[] = [];
  for (const part of input) {
    if (
      !text(part) ||
      !part ||
      part === '.' ||
      part === '..' ||
      /[/\\]/.test(part)
    ) {
      throw invalid();
    }
    if (part.length > 128) throw limit();
    path.push(part);
  }
  if (suffix(path).length > maxPath) throw limit();
  return path;
}

function suffix(path: readonly string[]) {
  return path.map(part => '/' + encodeURIComponent(part)).join('');
}

/** The address below the workspace. All path components are opaque IDs. */
export function viewPath(
  pluginId: string,
  id: string,
  params: ViewParams,
  path?: readonly string[]
) {
  const search = query(params);
  const root = '/plugin/' + pluginId + '/' + id;
  const address = root + suffix(checkPath(path)) + (search && '?' + search);
  if (address.length > 8192) throw limit();
  return address;
}

function decodeQuery(value: string) {
  return decodeURIComponent(value.replaceAll('+', ' '));
}

/** Check links before activation. Leave AFFiNE's workspace flags to the app. */
export function readViewPath(pathname: string, search: string) {
  if (pathname.length + search.length > 8192) return;
  const [base, module, pluginId, id, ...segments] = pathname.split('/');
  if (
    base !== '' ||
    module !== 'plugin' ||
    !identifier.safeParse(pluginId).success ||
    !id ||
    !/^[\w.-]+$/.test(id) ||
    ![pluginId, pluginId.split('.').at(-1)].some(
      owner =>
        owner && id.startsWith(owner + '.') && id.length > owner.length + 1
    )
  )
    return;
  if (segments.at(-1) === '') segments.pop();
  try {
    const path = checkPath(segments.map(part => decodeURIComponent(part)));
    const fields = new Map<string, string>();
    for (const pair of search.replace(/^\?/, '').split('&')) {
      const split = pair.indexOf('=');
      const key = decodeQuery(split < 0 ? pair : pair.slice(0, split));
      if (!key.startsWith(prefix)) continue;
      const name = key.slice(prefix.length);
      if (fields.has(name)) return;
      fields.set(name, split < 0 ? '' : decodeQuery(pair.slice(split + 1)));
    }
    const params = checkParams(Object.fromEntries(fields));
    return { pluginId, id, params, path };
  } catch {
    // Invalid escape sequences and over-limit inputs are unavailable targets.
    return;
  }
}
