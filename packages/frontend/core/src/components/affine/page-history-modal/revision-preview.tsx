import { Loading, RadioGroup, Scrollable } from '@affine/component';
import type {
  DialogComponentProps,
  WORKSPACE_DIALOG_SCHEMA,
} from '@affine/core/modules/dialogs';
import {
  WorkspaceService,
  WorkspacesService,
} from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import type { DocMode } from '@blocksuite/affine/model';
import { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
import type { Store } from '@blocksuite/affine/store';
import { useFramework, useService } from '@toeverything/infra';
import { useEffect, useMemo, useRef, useState } from 'react';
import { applyUpdate } from 'yjs';

import {
  type EdgelessEditor,
  LitDocEditor,
  LitEdgelessEditor,
} from '../../../blocksuite/editors';
import { getViewManager } from '../../../blocksuite/manager/view';
import { AffineErrorBoundary } from '../affine-error-boundary';
import { createShellWorkspace } from './data';

type Props = DialogComponentProps<WORKSPACE_DIALOG_SCHEMA['page-revision']>;

/** Only the selected revision, in a disposable store. Do not copy the live
 * workspace index or populate the ordinary history screen's snapshot cache. */
export default function RevisionPreview({
  workspaceId,
  docId,
  timestamp,
  snapshot,
  close,
}: Props) {
  const t = useI18n();
  const workspace = useService(WorkspaceService).workspace;
  const workspaces = useService(WorkspacesService);
  const [page, setPage] = useState<Store>();
  const [mode, setMode] = useState<DocMode>('page');
  const framework = useFramework();
  const specs = useMemo(() => {
    // Use BlockSuite's native preview extensions. An ordinary editor expects a
    // live note and exposes its property controls, comments and backlinks.
    const manager = getViewManager()
      .config.init()
      .foundation(framework)
      .theme(framework).value;
    return manager.get(mode === 'page' ? 'preview-page' : 'preview-edgeless');
  }, [framework, mode]);
  const canvas = useRef<EdgelessEditor | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const onClose = useRef(close);
  onClose.current = close;
  useEffect(() => {
    let shell: ReturnType<typeof createShellWorkspace> | undefined;
    try {
      if (workspace.id !== workspaceId) throw new Error('Workspace changed');
      shell = createShellWorkspace(
        workspaceId,
        docId,
        timestamp,
        workspaces.getWorkspaceFlavourProvider(workspace.meta)
      );
      // This shell never receives a live workspace index, so create its
      // empty metadata list before adding the one read-only document.
      shell.docCollection.meta.initialize();
      const revision = shell.docCollection
        .createDoc(docId + '-' + timestamp)
        .getStore();
      revision.readonly = true;
      revision.load(() => applyUpdate(revision.spaceDoc, snapshot));
      setPage(revision);
    } catch {
      onClose.current('unavailable');
    }
    return () => shell?.dispose();
  }, [docId, snapshot, timestamp, workspace, workspaceId, workspaces]);
  useEffect(() => {
    const editor = canvas.current;
    // Measure the panel that gives the nested editor its viewport.
    const container = panel.current;
    if (!editor || !container || mode !== 'edgeless') return;
    let active = true;
    const fit = () => {
      if (
        !active ||
        !editor.isConnected ||
        !container.clientWidth ||
        !container.clientHeight
      )
        return;
      const gfx = editor.std.get(GfxControllerIdentifier);
      gfx.viewport.onResize();
      gfx.fitToScreen({ padding: [16, 16, 16, 16], smooth: false });
    };
    const observer = new ResizeObserver(fit);
    editor.updateComplete
      .then(() => {
        if (active) {
          observer.observe(container);
          fit();
        }
      })
      .catch(() => {
        if (active) onClose.current('unavailable');
      });
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [mode, page]);
  if (!page) return <Loading size={24} />;
  return (
    <AffineErrorBoundary>
      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          paddingBlockEnd: 8,
        }}
      >
        <RadioGroup
          itemHeight={44}
          width="min(100%, 300px)"
          items={[
            { value: 'page', label: t.Page() },
            { value: 'edgeless', label: t.Edgeless() },
          ]}
          value={mode}
          onChange={setMode}
        />
      </div>
      <div ref={panel} style={{ minHeight: 0, flex: 1, overflow: 'hidden' }}>
        {mode === 'page' ? (
          <Scrollable.Root>
            <Scrollable.Viewport className="affine-page-viewport">
              <LitDocEditor specs={specs} doc={page} />
            </Scrollable.Viewport>
            <Scrollable.Scrollbar />
          </Scrollable.Root>
        ) : (
          <LitEdgelessEditor
            ref={canvas}
            style={{
              display: 'grid',
              gridTemplate: 'minmax(0, 1fr) / minmax(0, 1fr)',
              height: '100%',
            }}
            specs={specs}
            doc={page}
          />
        )}
      </div>
    </AffineErrorBoundary>
  );
}
