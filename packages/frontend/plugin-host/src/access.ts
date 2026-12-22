import { affineWorkspace } from './affine-workspace';
import type { Host } from './host';

export function bindPermissions(runtime: Host) {
  runtime.binding.docReadPermission = async (workspace, id) => {
    const ws = affineWorkspace(workspace);
    if (ws.openOptions.isSharedMode) {
      return false;
    }
    if (ws.flavour === 'local') {
      return true;
    }
    const { GuardService } = await import('../../core/src/modules/permissions');
    return ws.scope.get(GuardService).can('Doc_Read', id);
  };
  runtime.binding.docPermission = async (workspace, id) => {
    const ws = affineWorkspace(workspace);
    if (ws.openOptions.isSharedMode) {
      return () => false;
    }
    if (ws.flavour === 'local') {
      return () => true;
    }
    const { GuardService } = await import('../../core/src/modules/permissions');
    const guard = ws.scope.get(GuardService);
    const permission = guard.can$('Doc_Update', id);
    if (permission.value === undefined) {
      await guard.can('Doc_Update', id).catch(() => false);
    }
    return () => permission.value === true;
  };
  runtime.binding.opened.subscribe(() => {
    const ws = affineWorkspace(runtime.binding.require());
    if (ws.flavour === 'local' || ws.openOptions.isSharedMode) {
      return;
    }
    runtime.binding.canWriteWorkspace = false;
    import('../../core/src/modules/permissions')
      .then(async ({ GuardService }) => {
        const guard = ws.scope.get(GuardService);
        if (!Object.is(ws, runtime.binding.workspace)) {
          return;
        }
        const permission = guard.can$('Workspace_Properties_Update');
        const sub = permission.subscribe(value => {
          if (Object.is(ws, runtime.binding.workspace)) {
            runtime.binding.canWriteWorkspace = value === true;
          }
        });
        const off = runtime.binding.closed.subscribe(() => {
          sub.unsubscribe();
          off();
        });
        if (permission.value === undefined) {
          await guard.can('Workspace_Properties_Update');
        }
      })
      .catch(console.warn);
  });
}
