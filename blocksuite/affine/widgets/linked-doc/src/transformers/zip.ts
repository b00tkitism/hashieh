import {
  replaceIdMiddleware,
  titleMiddleware,
} from '@blocksuite/affine-shared/adapters';
import { sha } from '@blocksuite/global/utils';
import {
  type BeforeImportPayload,
  type DocSnapshot,
  extMimeMap,
  getAssetName,
  type Schema,
  type Store,
  transferHooks,
  Transformer,
  type Workspace,
} from '@blocksuite/store';

import { download, Unzip, Zip } from './utils.js';

/** Whether there is data outside documents that an archive could include. */
function hasWorkspaceData(collection: Workspace) {
  return [...transferHooks.archiveData.values()].some(
    ({ save }) => save(collection.doc) !== undefined
  );
}

/**
 * @param options.workspaceData Include data that embedders keep for the whole
 * workspace. It can concern other documents than `docs`, so ask the user.
 */
async function exportDocs(
  collection: Workspace,
  schema: Schema,
  docs: Store[],
  options: { workspaceData?: boolean } = {}
) {
  const zip = new Zip();
  const job = new Transformer({
    schema,
    blobCRUD: collection.blobSync,
    docCRUD: {
      create: (id: string) => collection.createDoc(id).getStore({ id }),
      get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
      delete: (id: string) => collection.removeDoc(id),
    },
    middlewares: [
      ...transferHooks.snapshots,
      replaceIdMiddleware(collection.idGenerator),
      titleMiddleware(collection.meta.docMetas),
    ],
  });

  const snapshots = docs
    .map(job.docToSnapshot)
    .filter((snapshot): snapshot is DocSnapshot => !!snapshot);
  await Promise.all(
    snapshots.map(async snapshot => {
      // Use the title and id as the snapshot file name
      const title = snapshot.meta.title || 'untitled';
      const id = snapshot.meta.id;
      const snapshotName = `${title}-${id}.snapshot.json`;
      await zip.file(snapshotName, JSON.stringify(snapshot, null, 2));
    })
  );

  for (const [name, create] of transferHooks.archiveNotices) {
    const notice = create(snapshots, collection.idGenerator);
    if (notice) {
      await zip.file(
        `compatibility/${name}.snapshot.json`,
        JSON.stringify({ ...notice, compatibilityNotice: name })
      );
    }
  }

  const pathBlobIdMap = job.assetsManager.getPathBlobIdMap();
  if (options.workspaceData) {
    for (const [name, { save }] of transferHooks.archiveData) {
      const saved = save(collection.doc);
      if (saved) {
        await zip.file(`workspace/${name}.json`, JSON.stringify(saved.data));
        saved.blobs.forEach(id => pathBlobIdMap.set(`${name}:${id}`, id));
      }
    }
  }

  const assets = zip.folder('assets');
  const assetsMap = job.assets;

  // Add blobs to assets folder, if failed, log the error and continue
  const results = await Promise.all(
    Array.from(new Set(pathBlobIdMap.values())).map(async blobId => {
      try {
        await job.assetsManager.readFromBlob(blobId);
        const ext = getAssetName(assetsMap, blobId).split('.').at(-1);
        const blob = assetsMap.get(blobId);
        if (blob) {
          await assets.file(`${blobId}.${ext}`, blob);
          return { success: true, blobId };
        }
        return { success: false, blobId, error: 'Blob not found' };
      } catch (error) {
        console.error(`Failed to process blob: ${blobId}`, error);
        return { success: false, blobId, error };
      }
    })
  );

  const failures = results.filter(r => !r.success);
  if (failures.length > 0) {
    console.warn(`Failed to process ${failures.length} blobs:`, failures);
  }

  const downloadBlob = await zip.generate();
  // Use the collection id as the zip file name
  return download(downloadBlob, `${collection.id}.bs.zip`);
}

/**
 * @param onSkipped Receives the block types that could not be imported and the
 * number of documents that failed, when there are any. Nothing else reports them.
 * @param confirmWorkspaceData Asked after the documents are imported, and only
 * if the archive carries data for the whole workspace. That data is skipped
 * unless this returns true.
 */
async function importDocs(
  collection: Workspace,
  schema: Schema,
  imported: Blob,
  onSkipped?: (flavours: string[], docs: number) => void,
  confirmWorkspaceData?: () => boolean | Promise<boolean>
) {
  const unzip = new Unzip();
  await unzip.load(imported);

  const assetBlobs: [string, Blob][] = [];
  const snapshotsBlobs: Blob[] = [];
  const workspaceData: [string, Blob][] = [];

  for (const { path, content: blob } of unzip) {
    if (path.includes('MACOSX') || path.includes('DS_Store')) {
      continue;
    }

    if (path.startsWith('assets/')) {
      assetBlobs.push([path, blob]);
      continue;
    }

    if (path === 'info.json') {
      continue;
    }

    const data = /^workspace\/([^/]+)\.json$/.exec(path)?.[1];
    if (data && transferHooks.archiveData.has(data)) {
      workspaceData.push([data, blob]);
      continue;
    }

    if (path.endsWith('.snapshot.json')) {
      const notice = /^compatibility\/([^/]+)\.snapshot\.json$/.exec(path)?.[1];
      if (
        notice &&
        transferHooks.archiveNotices.has(notice) &&
        JSON.parse(await blob.text()).compatibilityNotice === notice
      ) {
        continue;
      }
      snapshotsBlobs.push(blob);
      continue;
    }
  }

  // The first subscriber sees the ID in the archive, the last one its new ID.
  const ids = new Map<string, string>();
  let archived = '';
  const importedId = (payload: BeforeImportPayload) =>
    payload.type === 'page'
      ? payload.snapshot.meta.id
      : payload.type === 'block'
        ? payload.snapshot.id
        : '';

  const job = new Transformer({
    schema,
    blobCRUD: collection.blobSync,
    docCRUD: {
      create: (id: string) => collection.createDoc(id).getStore({ id }),
      get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
      delete: (id: string) => collection.removeDoc(id),
    },
    middlewares: [
      ({ slots }) => {
        const subscription = slots.beforeImport.subscribe(payload => {
          archived = importedId(payload);
        });
        return () => subscription.unsubscribe();
      },
      ...transferHooks.snapshots,
      replaceIdMiddleware(collection.idGenerator),
      ({ slots }) => {
        const subscription = slots.beforeImport.subscribe(payload => {
          if (archived) {
            ids.set(archived, importedId(payload));
          }
        });
        return () => subscription.unsubscribe();
      },
      titleMiddleware(collection.meta.docMetas),
    ],
  });
  const assetsMap = job.assets;

  assetBlobs.forEach(([name, blob]) => {
    const nameWithExt = name.replace('assets/', '');
    const assetsId = nameWithExt.replace(/\.[^/.]+$/, '');
    const ext = nameWithExt.split('.').at(-1) ?? '';
    const mime = extMimeMap.get(ext) ?? '';
    const file = new File([blob], nameWithExt, {
      type: mime,
    });
    assetsMap.set(assetsId, file);
  });

  const docs = await Promise.all(
    snapshotsBlobs.map(async blob => {
      const json = await blob.text();
      const snapshot = JSON.parse(json) as DocSnapshot;
      const tasks: Promise<void>[] = [];

      job.walk(snapshot, block => {
        const sourceId = block.props?.sourceId as string | undefined;

        if (sourceId && sourceId.startsWith('/')) {
          const removeSlashId = sourceId.replace(/^\//, '');

          if (assetsMap.has(removeSlashId)) {
            const blob = assetsMap.get(removeSlashId)!;

            tasks.push(
              blob
                .arrayBuffer()
                .then(buffer => sha(buffer))
                .then(hash => {
                  assetsMap.set(hash, blob);
                  block.props.sourceId = hash;
                })
            );
          }
        }
      });

      await Promise.all(tasks);

      return job.snapshotToDoc(snapshot);
    })
  );

  // Image and attachment blocks store their own files. These are the files
  // that only metadata refers to.
  const files = new Set(job.assetsManager.getPathBlobIdMap().values());
  if (workspaceData.length && (await confirmWorkspaceData?.())) {
    for (const [name, blob] of workspaceData) {
      const { restore } = transferHooks.archiveData.get(name)!;
      const data = JSON.parse(await blob.text());
      for (const { id, type } of restore(collection.doc, data, ids)) {
        files.add(id);
        const file = assetsMap.get(id);
        if (file && type && file.type !== type) {
          assetsMap.set(id, new Blob([file], { type }));
        }
      }
    }
  }
  for (const id of files) {
    const file = assetsMap.get(id);
    // Never replace a file of this workspace with other content.
    if (file && (await sha(await file.arrayBuffer())) === id) {
      await job.assetsManager.writeToBlob(id);
    }
  }

  const failed = docs.filter(doc => !doc).length;
  if (job.skipped.size || failed) {
    onSkipped?.([...job.skipped], failed);
  }
  return docs;
}

export const ZipTransformer = {
  hasWorkspaceData,
  exportDocs,
  importDocs,
};
