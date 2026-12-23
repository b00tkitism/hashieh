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

// The MIME types that the file names in `assets/` cannot express, by asset ID.
// Importers without support for this file skip it.
const assetTypes = 'asset-types.json';

async function readAssetTypes(blob: Blob | undefined) {
  const types = new Map<string, string>();
  if (blob) {
    try {
      const saved: unknown = JSON.parse(await blob.text());
      for (const [id, type] of Object.entries(saved ?? {})) {
        if (typeof type === 'string') {
          types.set(id, type);
        }
      }
    } catch (error) {
      console.error('Failed to read the asset types of an archive', error);
    }
  }
  return types;
}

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

  const types: [string, string][] = [];
  const assets = zip.folder('assets');
  const assetsMap = job.assets;

  // Add blobs to assets folder, if failed, log the error and continue
  const results = await Promise.all(
    Array.from(new Set(pathBlobIdMap.values())).map(async blobId => {
      try {
        await job.assetsManager.readFromBlob(blobId);
        const ext = getAssetName(assetsMap, blobId).split('.').at(-1) ?? '';
        const blob = assetsMap.get(blobId);
        if (blob) {
          if (blob.type !== (extMimeMap.get(ext) ?? '')) {
            types.push([blobId, blob.type]);
          }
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

  if (types.length) {
    await zip.file(assetTypes, JSON.stringify(Object.fromEntries(types)));
  }

  const downloadBlob = await zip.generate();
  // Use the collection id as the zip file name
  return download(downloadBlob, `${collection.id}.bs.zip`);
}

/**
 * @param onSkipped Receives the block types that could not be imported, the
 * number of documents that failed, and whether data for the whole workspace was
 * unreadable, when there are any. Nothing else reports them.
 * @param confirmWorkspaceData Asked after the documents and their files are
 * imported, and only if the archive carries data for the whole workspace. That
 * data is skipped unless this returns true.
 */
async function importDocs(
  collection: Workspace,
  schema: Schema,
  imported: Blob,
  onSkipped?: (
    flavours: string[],
    docs: number,
    workspaceData: boolean
  ) => void,
  confirmWorkspaceData?: () => boolean | Promise<boolean>
) {
  const unzip = new Unzip();
  await unzip.load(imported);

  const assetBlobs: [string, Blob][] = [];
  const snapshotsBlobs: Blob[] = [];
  const workspaceData: [string, Blob][] = [];
  let typesBlob: Blob | undefined;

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

    if (path === assetTypes) {
      typesBlob = blob;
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
  const types = await readAssetTypes(typesBlob);

  assetBlobs.forEach(([name, blob]) => {
    const nameWithExt = name.replace('assets/', '');
    const assetsId = nameWithExt.replace(/\.[^/.]+$/, '');
    const ext = nameWithExt.split('.').at(-1) ?? '';
    const mime = types.get(assetsId) ?? extMimeMap.get(ext) ?? '';
    const file = new File([blob], nameWithExt, {
      type: mime,
    });
    assetsMap.set(assetsId, file);
  });

  // Read every document before creating any. A damaged one then leaves nothing
  // behind that a second attempt would duplicate.
  const snapshots = await Promise.all(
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

      return snapshot;
    })
  );
  const docs = await Promise.all(
    snapshots.map(snapshot => job.snapshotToDoc(snapshot))
  );

  const writeFiles = async (files: ReadonlySet<string>) => {
    for (const id of files) {
      const file = assetsMap.get(id);
      // Never replace a file of this workspace with other content.
      if (file && (await sha(await file.arrayBuffer())) === id) {
        await job.assetsManager.writeToBlob(id);
      }
    }
  };
  // Image and attachment blocks store their own files. These are the files
  // that only metadata refers to. The pages exist now and need them, whatever
  // becomes of the workspace data: its question can stay open for hours.
  await writeFiles(new Set(job.assetsManager.getPathBlobIdMap().values()));

  const unreadable = new Set<string>();
  const skipData = (name: string, error: unknown) => {
    console.error(`Failed to import workspace data: ${name}`, error);
    unreadable.add(name);
  };
  const readable: [string, unknown][] = [];
  for (const [name, blob] of workspaceData) {
    try {
      readable.push([name, JSON.parse(await blob.text())]);
    } catch (error) {
      skipData(name, error);
    }
  }
  if (readable.length && (await confirmWorkspaceData?.())) {
    const files = new Set<string>();
    for (const [name, data] of readable) {
      try {
        const { restore } = transferHooks.archiveData.get(name)!;
        for (const { id, type } of restore(collection.doc, data, ids)) {
          files.add(id);
          const file = assetsMap.get(id);
          if (file && type && file.type !== type) {
            assetsMap.set(id, new Blob([file], { type }));
          }
        }
      } catch (error) {
        skipData(name, error);
      }
    }
    await writeFiles(files);
  }

  const failed = docs.filter(doc => !doc).length;
  if (job.skipped.size || failed || unreadable.size) {
    onSkipped?.([...job.skipped], failed, unreadable.size > 0);
  }
  return docs;
}

export const ZipTransformer = {
  hasWorkspaceData,
  exportDocs,
  importDocs,
};
