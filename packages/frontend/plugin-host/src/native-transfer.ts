import type { AccessContext } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { platformFiles } from './files';
import type { Host } from './host';
import { abortable, bounded } from './lifetime';
import { type NativePage, nativePage } from './native-page';
import { type TransferAccess, transferAccess } from './native-transfer-access';
import { planImport } from './native-transfer-import';
import { pageRenderer } from './native-transfer-render';
import { capturePage } from './native-transfer-snapshot';
import {
  type ExportOptions,
  exportOptions,
  type Format,
  type TransferOptions,
  transferOptions,
  unavailableTransfer,
  type Warning,
} from './native-transfer-types';
import { writeArchive } from './native-transfer-zip';
import type { Options } from './plugin';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const active = new WeakSet<Host>();
const cancelled = Object.freeze({ status: 'cancelled' as const });
type Platform = ReturnType<typeof platformFiles>['files'];

function nameFor(title: string, format: Format) {
  if (format === 'print') return '';
  const base =
    Array.from(
      title
        .replace(/[/\\:*?"<>|\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, '_')
        .trim()
    )
      .slice(0, 64)
      .join('')
      .replace(/^\.+|\.+$/g, '') || 'AFFiNE';
  return base + '.' + (format === 'archive' ? 'bs.zip' : format);
}

async function exportPage(
  context: AccessContext,
  access: TransferAccess,
  page: NativePage,
  format: Format,
  platform: Platform,
  confirm?: ConfirmChange
) {
  const { note } = page;
  const { session, signal, check, report } = access;
  note.body.on('update', access.cancel);
  let frame: ReturnType<typeof pageRenderer> | undefined;
  try {
    await access.authorize();
    const title = page.title(note.id);
    const name = nameFor(title, format);
    const result = await confirmedChange(
      context,
      session,
      confirm,
      async () => {
        report('reading', 1, 5);
        const captured = await abortable(
          signal,
          bounded(() => capturePage(access, page), 30000)
        );
        const warnings: Warning[] =
          format === 'archive' ? ['page-archive'] : ['visual-layout'];
        if (format === 'pdf') warnings.push('rasterized-pdf');
        if (captured.records && format === 'archive')
          warnings.push('extension-records');
        let blob: Blob | undefined;
        report('review', 2, 5);
        return {
          proposal: {
            kind: 'native-export',
            doc: { id: note.id, title },
            name,
            format,
            files: captured.files.size,
            warnings,
          },
          async authorize() {
            report('rendering', 3, 5);
            await access.authorize();
            await abortable(
              signal,
              bounded(async () => {
                await captured.loadFiles();
                if (format === 'archive') {
                  blob = await writeArchive(
                    JSON.stringify(captured.snapshot),
                    captured.assets,
                    signal
                  );
                } else {
                  const { html, assets } = await captured.visual();
                  check();
                  frame = pageRenderer(signal);
                  blob = await frame.render(format, html, assets);
                }
              }, 30000)
            );
            report('saving', 4, 5);
            await access.authorize();
            page.validate([...captured.targets], false);
          },
          async commit() {
            access.authorized();
            page.validate([...captured.targets], false);
            if (format === 'print') {
              if (!frame) throw unavailableTransfer();
              frame.print();
              return { status: 'started' as const, format, warnings };
            }
            if (!blob) throw unavailableTransfer();
            const status = await platform.save(name, blob, { signal });
            return status === 'cancelled'
              ? cancelled
              : { status, format, warnings };
          },
        };
      }
    );
    if (result === 'cancelled') return cancelled;
    if (result.status !== 'cancelled') report('complete', 5, 5);
    return result;
  } finally {
    frame?.dispose();
    note.body.off('update', access.cancel);
  }
}

async function importArchive(
  data: DataContext,
  context: AccessContext,
  access: TransferAccess,
  platform: Platform,
  confirm?: ConfirmChange
) {
  const { session, signal, report } = access;
  // Open the native picker in the original event, before any asynchronous
  // checks. A file supplied by the extension is never accepted here.
  report('choosing', 0, 6);
  const [file] = await platform.pick({ accept: ['.zip'], signal });
  session.validate();
  if (!file) return cancelled;
  report('checking', 1, 6);
  await access.authorize();
  report('reading', 2, 6);
  let plan: Awaited<ReturnType<typeof planImport>> | undefined;
  try {
    const result = await confirmedChange(
      context,
      session,
      confirm,
      async () => {
        const reading = planImport(data, access, file);
        try {
          plan = await abortable(
            signal,
            bounded(() => reading, 30000)
          );
        } catch (error) {
          reading.then(
            late => late.dispose(),
            () => {}
          );
          throw error;
        }
        const prepared = plan;
        report('review', 3, 6);
        return {
          proposal: prepared.proposal,
          async authorize() {
            report('importing', 4, 6);
            await access.authorize();
            report('saving', 5, 6);
            await prepared.storeFiles();
            await access.authorize();
          },
          commit: prepared.commit,
        };
      }
    );
    if (result === 'cancelled') return cancelled;
    report('complete', 6, 6);
    return result;
  } finally {
    plan?.dispose();
  }
}

export function nativeTransferAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange,
  nativeSave?: Options['nativeSave'],
  scope?: (id: string) => void
) {
  const open = nativePage(data, context, get);
  const platform = platformFiles(data.lifetime, nativeSave).files;
  const { host } = context;
  async function run<T>(
    ws: WorkspaceInfo,
    options: TransferOptions,
    id: string | undefined,
    work: (access: TransferAccess) => Promise<T>
  ) {
    if (active.has(host))
      throw new PluginError('busy', 'Another transfer is in progress');
    const access = transferAccess(context, ws, options, id, scope);
    active.add(host);
    try {
      return await work(access);
    } catch (error) {
      access.session.validate();
      if (error instanceof PluginError) throw error;
      // File names, converter exceptions and imported content stay private.
      throw unavailableTransfer();
    } finally {
      access.dispose();
      active.delete(host);
    }
  }
  return {
    async exportPage(
      workspace: WorkspaceInfo,
      id: string,
      input: ExportOptions
    ) {
      const ws = { id: workspace?.id };
      checkId(ws, id);
      const options = parse(exportOptions, input);
      const { format } = options;
      return run(ws, options, id, async access => {
        if (format === 'print' && nativeSave) throw unavailableTransfer();
        access.report('checking', 0, 5);
        return open(ws, id, { signal: access.signal }, 'read', page =>
          exportPage(context, access, page, format, platform, confirm)
        );
      });
    },
    async importArchive(workspace: WorkspaceInfo, input: TransferOptions = {}) {
      const options = parse(transferOptions, input);
      return run({ id: workspace?.id }, options, undefined, access =>
        importArchive(data, context, access, platform, confirm)
      );
    },
  };
}
