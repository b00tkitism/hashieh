import type { AccessContext } from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { portablePage } from './cross-workspace-portability';
import type { CopyProposal } from './cross-workspace-review';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import type { NativePage } from './native-page';
import { type TransferAccess, transferAccess } from './native-transfer-access';
import { planImport } from './native-transfer-import';
import { capturePage } from './native-transfer-snapshot';
import {
  largeTransfer,
  maxFiles,
  unavailableTransfer,
} from './native-transfer-types';
import { writeArchive } from './native-transfer-zip';
import { approvedText } from './scoped-notes-actions';
import type { ScopeSession } from './scoped-notes-model';
import type { ScopeTarget } from './scoped-notes-target';

type Captured = Awaited<ReturnType<typeof capturePage>>;

/** The user sees the actual attachment names plus distinct image and retained
 * file sizes. A different name pointing to the same bytes is still disclosed. */
function describeFiles(source: Captured) {
  const files: CopyProposal['files'] = [];
  const names = new Map<string, Set<string>>();
  const add = (id: string, name: string) => {
    const file = source.assets.get(id);
    if (!file) throw unavailableTransfer();
    const seen = names.get(id) ?? new Set<string>();
    if (seen.has(name)) return;
    if (files.length >= maxFiles) throw largeTransfer();
    seen.add(name);
    names.set(id, seen);
    files.push({ name, size: file.size, type: file.type });
  };
  for (const { flavour, props } of source.blocks.values()) {
    if (flavour !== 'affine:attachment' && flavour !== 'affine:image') continue;
    if (typeof props.sourceId !== 'string') throw unavailableTransfer();
    add(props.sourceId, typeof props.name === 'string' ? props.name : '');
  }
  for (const id of source.assets.keys()) if (!names.has(id)) add(id, '');
  return files;
}

/** Nothing from the source binding is ever installed in the destination.
 * The internal page archive goes through the same bounded converter, asset
 * checks, ID remapping and new-page rollback as the native import flow. */
export async function copyApprovedPage(
  flow: ScopeSession,
  target: ScopeTarget,
  destination: AccessContext,
  data: DataContext,
  page: NativePage,
  signal: AbortSignal,
  confirm?: ConfirmChange
) {
  const { cross } = flow.panel;
  if (!cross?.copy)
    throw new PluginError('permission_denied', 'Copy was not approved');
  const { id, body } = page.note;
  const from = transferAccess(flow.access, flow.ws, { signal }, id, key => {
    // A linked document ID must never resolve to an unrelated page with the
    // same ID in the other workspace. Only links within this page can remap.
    if (key !== id) throw unavailableTransfer();
    target.check(key);
  });
  let to: TransferAccess | undefined;
  let plan: Awaited<ReturnType<typeof planImport>> | undefined;
  const validateSource = () => {
    from.authorized();
    page.validate([], false);
    if (
      (flow.workspace.docCollection.meta?.name ?? '') !==
      flow.panel.workspace.label
    )
      throw stale();
  };
  body.on('update', from.cancel);
  try {
    const into = transferAccess(
      destination,
      { id: cross.destination.id },
      { signal: from.signal }
    );
    to = into;
    // Whichever authority replies first may be invalidated while the other
    // request is pending. Recheck the pair, never retry a dispatched write.
    const authorizeBoth = async () => {
      const start = performance.now();
      for (let attempt = 0; attempt < 4; attempt++) {
        await Promise.all([from.authorize(), into.authorize()]);
        if (from.current() && into.current()) return;
        if (performance.now() - start > 10000) break;
      }
      throw new PluginError('busy', 'Workspace permissions are changing');
    };
    const result = await confirmedChange(
      destination,
      into.session,
      confirm,
      async () => {
        await authorizeBoth();
        validateSource();

        const captured = await capturePage(from, page);
        portablePage(captured);
        await captured.loadFiles();
        const snapshot = JSON.stringify(captured.snapshot);
        const snapshotBytes = new TextEncoder().encode(snapshot).byteLength;
        const archive = await abortable(
          into.signal,
          bounded(
            () => writeArchive(snapshot, captured.assets, into.signal),
            30000
          )
        );

        const importing = planImport(
          data,
          into,
          new File([archive], 'copy.bs.zip', { type: archive.type }),
          {
            authorizeBoth,
            validateSource,
            publishing: () => body.off('update', from.cancel),
          }
        );
        try {
          plan = await abortable(
            into.signal,
            bounded(() => importing, 30000)
          );
        } catch (error) {
          importing.then(
            late => late.dispose(),
            () => {}
          );
          throw error;
        }
        const pending = plan;
        const [created] = pending.proposal.pages;
        if (
          pending.proposal.pages.length !== 1 ||
          !created ||
          created.id === id
        )
          throw unavailableTransfer();
        await from.authorize();
        validateSource();
        const { account } = flow.session;
        const proposal: CopyProposal = {
          ...cross,
          kind: 'copy-request',
          source: flow.panel.workspace,
          ...(account && {
            originAccount: { id: account.id, label: account.name },
          }),
          original: { id, label: page.title(id) },
          created: { id: created.id, label: created.title },
          preview: approvedText(body).text.slice(0, 513),
          files: describeFiles(captured),
          bytes: [...captured.assets.values()].reduce(
            (total, blob) => total + blob.size,
            snapshotBytes
          ),
          blocks: captured.blocks.size,
          records: captured.records,
        };

        return {
          proposal,
          async authorize() {
            await authorizeBoth();
            validateSource();

            await pending.storeFiles();

            await authorizeBoth();
            validateSource();
          },
          async commit() {
            validateSource();
            into.authorized();
            const saved = await pending.commit();

            return {
              status: 'copied' as const,
              workspaceId: cross.destination.id,
              id: saved.docIds[0],
              files: captured.assets.size,
            };
          },
        };
      }
    );
    return result === 'cancelled' ? { status: 'cancelled' as const } : result;
  } catch (error) {
    from.session.validate();
    to?.session.validate();
    if (error instanceof PluginError) throw error;
    throw unavailableTransfer();
  } finally {
    body.off('update', from.cancel);
    plan?.dispose();
    to?.dispose();
    from.dispose();
  }
}
