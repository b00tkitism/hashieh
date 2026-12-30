import type { Endpoint } from '@affine/realtime/record-edges';
import { z } from 'zod';

import { isOrdinaryWorkspaceDoc } from '../../native';
import type { BackendRuntimeProvider } from '../backend-runtime';
import type { DocReader } from '../doc/reader';
import type { PermissionAccess } from '../permission';
import { projectDocSearch } from '../utils/blocksuite';
import type { RecordRights } from './permissions';

/** Resolve only logical page IDs from the current root. The permission engine
 * uses their physical IDs. Never accept a raw workspace, surface or alias. */
export async function visibleEdgeDocuments(
  permissions: PermissionAccess,
  reader: DocReader,
  runtime: BackendRuntimeProvider,
  rights: RecordRights,
  endpoints: Endpoint[],
  copy: boolean,
  verifyBlocks: boolean
) {
  const visible = new Map<string, string>();
  const { workspaceId, accountId } = rights.identity;
  const ids = new Set(
    endpoints.flatMap(item => (item.kind === 'record' ? [] : [item.docId]))
  );
  if (!ids.size) return visible;
  const pages = new Set<string>();
  const requested = [...ids];
  for (let i = 0; i < requested.length; i += 100) {
    const only = requested.slice(i, i + 100);
    const raw = await runtime.executeDomainCommandV1({
      command: 'document_catalog',
      actorUserId: accountId,
      workspaceId,
      only,
      limit: only.length,
    });
    const result = z
      .object({
        ids: z.array(z.string()).max(only.length),
        hasMore: z.literal(false),
      })
      .parse(raw);
    for (const id of result.ids) if (only.includes(id)) pages.add(id);
  }
  const aliases = await reader.getDocIdAliases(workspaceId);
  const docs = [];
  for (const id of ids) {
    if (!pages.has(id) || !isOrdinaryWorkspaceDoc(workspaceId, id)) continue;
    const docId = aliases.get(id) ?? id;
    if (!isOrdinaryWorkspaceDoc(workspaceId, docId)) continue;
    docs.push({ id, docId });
  }
  const access = permissions.user(accountId).workspace(workspaceId);
  for (let i = 0; i < docs.length; i += 32) {
    let allowed = await access.docs(docs.slice(i, i + 32), 'Doc.Read');
    if (copy && allowed.length)
      allowed = await access.docs(allowed, 'Doc.Copy');
    for (const doc of allowed) visible.set(doc.id, doc.docId);
  }
  if (verifyBlocks) {
    const checked = new Map<string, Set<string>>();
    for (const endpoint of endpoints) {
      if (endpoint.kind !== 'block') continue;
      const { docId, blockId } = endpoint;
      const physical = visible.get(docId);
      if (!physical) continue;
      let ids = checked.get(physical);
      if (!ids) {
        const doc = await reader.getDoc(workspaceId, physical);
        if (!doc || doc.bin.byteLength > 16 * 1024 * 1024) {
          visible.delete(docId);
          continue;
        }
        // A server-side projection confirms indexed native blocks without
        // ever passing private block contents or labels through this API.
        const projection = projectDocSearch(doc.bin, physical, 'edge');
        ids = new Set(
          projection.units.flatMap(unit => (unit.blockId ? [unit.blockId] : []))
        );
        checked.set(physical, ids);
      }
      if (!ids.has(blockId)) visible.delete(docId);
    }
  }
  return visible;
}
