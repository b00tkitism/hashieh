import type { FrameworkProvider } from '@toeverything/infra';

import { affineWorkspace } from './affine-workspace';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import type { Host } from './host';

// The services and editor belong to the mounted document, so read them late.
export async function bindNavigation(
  runtime: Host,
  services: () => FrameworkProvider | undefined,
  bridge: () => EditorBridge | undefined
) {
  const [{ WorkbenchService }, { EditorService }] = await Promise.all([
    import('../../core/src/modules/workbench'),
    import('../../core/src/modules/editor'),
  ]);
  runtime.binding.view = () => {
    const editor = services()?.get(EditorService).editor;
    if (!editor || editor.doc.id !== runtime.binding.activeDocId) {
      return;
    }
    return {
      mode: editor.mode$.value,
      host: editor.editorContainer$.value?.host,
      watchHost: refresh => editor.editorContainer$.subscribe(refresh),
      switchMode() {
        if (editor.doc.trash$.value || editor.isSharedMode) {
          throw new PluginError('unavailable', 'Mode switching unavailable');
        }
        editor.setMode('edgeless');
        editor.setSelector(undefined);
      },
    };
  };
  runtime.binding.openDoc = (docId, blockId) => {
    if (
      docId === runtime.binding.activeDocId &&
      blockId &&
      bridge()?.reveal(blockId)
    ) {
      return;
    }
    const ws = affineWorkspace(runtime.binding.require());
    ws.scope.get(WorkbenchService).workbench.openDoc({
      docId,
      blockIds: blockId ? [blockId] : undefined,
    });
  };
}
