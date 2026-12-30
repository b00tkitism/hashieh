import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  unavailable,
} from './access-session';
import { affineWorkspace } from './affine-workspace';
import { services } from './doc-writes';
import { parse, PluginError } from './errors';
import { abortable, awaitTables, bounded } from './lifetime';
import { readyMetadata } from './metadata-session';
import type { WorkspaceInfo } from './workspace';
import {
  type InspectionOptions,
  inspectWorkspace,
} from './workspace-inspection';

const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    includeIcon: z.boolean().optional(),
  })
  .strict();
type ProfileOptions = z.infer<typeof options>;
type Icon =
  | { status: 'absent' | 'omitted' | 'unavailable' }
  | { status: 'ready'; png: Blob };
const stale = () =>
  new PluginError('stale', 'Read the workspace profile again');

/** Decode only the current workspace avatar. Never expose its storage
 * key, original file, metadata or an arbitrary blob-reading capability. */
async function thumbnail(
  session: AccessSession,
  key: unknown,
  include: boolean
): Promise<Icon> {
  if (key == null || key === '') return { status: 'absent' };
  if (!include) return { status: 'omitted' };
  if (typeof key !== 'string' || !/^[\w+=.-]{8,192}$/.test(key))
    return { status: 'unavailable' };
  const { workspace, signal } = session;
  try {
    const blob = await abortable(
      signal,
      affineWorkspace(workspace).docCollection.blobSync.get(key)
    );
    session.validate();
    if (!blob?.size || blob.size > 10 * 1024 * 1024)
      return { status: 'unavailable' };
    const img = new Image();
    const url = URL.createObjectURL(blob);
    try {
      img.src = url;
      await abortable(signal, img.decode());
      session.validate();
      const { naturalWidth: w, naturalHeight: h } = img;
      if (!w || !h || w > 4000 || h > 4000) return { status: 'unavailable' };
      const scale = Math.min(1, 128 / w, 128 / h);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return { status: 'unavailable' };
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const png = await abortable(
        signal,
        new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      );
      if (png?.type === 'image/png' && png.size > 0 && png.size <= 128 * 1024)
        return { status: 'ready', png };
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    session.validate();
  }
  return { status: 'unavailable' };
}

async function settings(session: AccessSession) {
  if (session.core.local) return null;
  const { config } = scoped(
    session,
    await session.request(session.core.access.policy)
  );
  if (
    !config ||
    [
      config.enableSharing,
      config.enableUrlPreview,
      config.enableAi,
      config.enableDocEmbedding,
    ].some(v => typeof v !== 'boolean')
  )
    throw unavailable();
  return {
    publicSharing: config.enableSharing,
    urlPreview: config.enableUrlPreview,
    ai: config.enableAi,
    documentEmbedding: config.enableDocEmbedding,
  };
}

export function workspaceProfilesAPI(context: AccessContext) {
  const { binding } = context.host;
  return {
    async profile(ws: WorkspaceInfo, raw: ProfileOptions = {}) {
      const { signal, includeIcon = false } = parse<ProfileOptions>(
        options,
        raw
      );
      return inspectWorkspace(
        context,
        ws,
        'profile',
        { signal },
        async (session, access) => {
          const { workspace, core } = session;
          const docs = services({ binding }, workspace);
          await awaitTables(session.signal, async pending => {
            await Promise.all([core.ready(pending), docs.ready(pending)]);
          });
          await readyMetadata(session, docs, 5000);
          const meta = workspace.rootYDoc.getMap('meta');
          const name = meta.get('name') ?? '';
          if (typeof name !== 'string' || name.length > 512)
            throw unavailable();
          const key = meta.get('avatar');
          const policy = await settings(session);
          const icon = await bounded(
            () => thumbnail(session, key, includeIcon),
            8000
          );
          if (name !== (meta.get('name') ?? '') || key !== meta.get('avatar'))
            throw stale();
          await readyMetadata(session, docs, 0);
          return () => {
            if (name !== (meta.get('name') ?? '') || key !== meta.get('avatar'))
              throw stale();
            return {
              id: workspace.id,
              kind: core.local ? ('local' as const) : ('cloud' as const),
              name,
              icon,
              role: access.role,
              isOwner: access.role === 'owner',
              canEdit: access.canEdit,
              settings: policy,
            };
          };
        }
      );
    },
    async requestProfileSettings(
      ws: WorkspaceInfo,
      raw: InspectionOptions = {}
    ) {
      const open = binding.openSettingsPage;
      return inspectWorkspace(
        context,
        ws,
        'settings',
        raw,
        async () => check => {
          const guard = () => {
            check();
            if (binding.openSettingsPage !== open) throw stale();
          };
          if (!open) throw unavailable();
          guard();
          open('workspace:preference', guard);
          return { status: 'opened' as const };
        }
      );
    },
  };
}
