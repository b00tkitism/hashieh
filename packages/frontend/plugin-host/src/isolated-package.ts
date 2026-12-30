import { PluginError } from './errors';
import type { Host } from './host';
import {
  type IsolatedProgram,
  maxProgramBytes,
  programFile,
  readIsolatedProgram,
} from './isolated-contract';
import { limits } from './limits';
import { manifest as schema } from './manifest';
import type { Entry } from './plugin';
import { digest } from './resource';

const denied = () =>
  new PluginError(
    'permission_denied',
    'A verified, approved isolated package is required'
  );
const hash = (value: unknown) =>
  digest(new TextEncoder().encode(JSON.stringify(value)));
export type IsolatedPrincipal = Readonly<{
  extensionId: string;
  version: string;
  packageDigest: string;
  installation: string | null;
  approval: string;
}>;
type Installed = { principal: IsolatedPrincipal; program: IsolatedProgram };
const verified = new WeakMap<Entry, Installed>();

export function checkPackage(
  host: Host,
  entry: Entry,
  principal: IsolatedPrincipal
) {
  const { source, manifest } = entry;
  const { extensionId: id, version, approval } = principal;
  entry.lifetime.assertActive();
  source.checkApproval?.();
  if (
    host.entries.get(id) !== entry ||
    manifest.tier !== 'isolated' ||
    manifest.id !== id ||
    manifest.version !== version ||
    source.development ||
    source.revoked ||
    !source.enabled ||
    !source.installed ||
    source.approval !== approval ||
    source.savedApproval !== approval ||
    host.storage.getItem('enabled:' + id) !== approval ||
    entry.installation !== principal.installation ||
    host.storage.getItem('installation:' + id) !== principal.installation ||
    !host.clientCompatibility(manifest).supported
  )
    throw denied();
}

/** Only verified file bytes may create an isolated identity. No renderer
 * loader, extension callback, or worker message supplies this principal.
 * It authenticates a local catalog decision, never a remote service call. */
export async function prepareIsolated(
  host: Host,
  entry: Entry,
  signal: AbortSignal
) {
  const { source, manifest } = entry;
  if (
    !source.isolatedBytes ||
    source.development ||
    source.css !== undefined ||
    source.schema ||
    source.assets.size
  )
    throw denied();
  const { manifest: metadata, program: body } =
    await source.isolatedBytes(signal);
  signal.throwIfAborted();
  if (metadata.size > limits.manifest || body.size > maxProgramBytes)
    throw denied();
  const raw = await metadata.arrayBuffer();
  const definition = schema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  );
  if (
    definition.tier !== 'isolated' ||
    JSON.stringify(definition) !== JSON.stringify(manifest)
  )
    throw denied();
  const { id, version } = definition;
  const files = [
    ['affine-plugin.json', await digest(raw)],
    [programFile, await digest(await body.arrayBuffer())],
  ];
  const principal = Object.freeze({
    extensionId: id,
    installation: entry.installation,
    version,
    packageDigest:
      'sha256:' + (await hash(['isolated-program', 1, id, version, files])),
    approval: 'sha256:' + (await hash([source.base, files])),
  });
  const program = await readIsolatedProgram(definition, body);
  signal.throwIfAborted();
  checkPackage(host, entry, principal);
  verified.set(entry, { principal, program });
  entry.lifetime.add(() => {
    verified.delete(entry);
  }, 'isolated program');
  return {};
}

export function isolatedPackage(host: Host, entry: Entry) {
  const installed = verified.get(entry);
  if (!installed) throw denied();
  checkPackage(host, entry, installed.principal);
  return installed;
}
