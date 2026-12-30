import type { AccessContext } from './access-session';
import { unavailable } from './access-session';
import type { WorkspaceInfo } from './workspace';
import {
  type InspectionOptions,
  inspectWorkspace,
} from './workspace-inspection';

/** Navigation only. The native integration owns authorization and all edits. */
export function openIntegrationSettings(
  context: AccessContext,
  ws: WorkspaceInfo,
  target: 'calendar' | 'readwise',
  input: InspectionOptions = {}
) {
  const { binding } = context.host;
  const open = binding.openSettingsPage;
  return inspectWorkspace(
    context,
    ws,
    { integration: 'settings.open', local: target === 'readwise' },
    input,
    async () => check => {
      const guard = () => {
        check();
        if (binding.openSettingsPage !== open) throw unavailable();
      };
      if (!open) throw unavailable();
      guard();
      open(
        target === 'calendar' ? 'integration:calendar' : 'integration:readwise',
        guard
      );
      return { status: 'opened' as const };
    }
  );
}
