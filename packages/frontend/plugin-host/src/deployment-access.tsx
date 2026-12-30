import { useI18n } from '@affine/i18n';
import { useEffect, useState } from 'react';

import type * as Registry from '../../core/src/commands/registry';
import type { AccessDialog } from './deployment-access-dialog';
import { accessRequested, reviewWorkspace } from './deployment-mode';
import { errorText } from './errors';
import type { Host } from './host';
import { notify } from './ui';

/** Keep permission controls available even when the build has no manager. */
export function DeploymentAccess({
  runtime,
  commands,
}: {
  runtime: Host;
  commands: typeof Registry;
}) {
  const t = useI18n();
  const [dialog, show] = useState<{ Dialog: typeof AccessDialog }>();
  useEffect(() => {
    let generation = 0;
    const dismiss = () => {
      generation++;
      show(undefined);
    };
    const open = () => {
      const workspace = reviewWorkspace(runtime);
      if (!workspace) return;
      const request = ++generation;
      import('./deployment-access-dialog')
        .then(({ AccessDialog: Dialog }) => {
          if (request === generation && reviewWorkspace(runtime) === workspace)
            show({ Dialog });
        })
        .catch(error => notify(errorText(error)));
    };
    const removeCommand = commands.registerAffineCommand({
      id: 'affine:review-access',
      label: () => t['com.affine.plugins.review-access'](),
      icon: null,
      preconditionStrategy: () => !!reviewWorkspace(runtime),
      run: open,
    });
    const disconnect = accessRequested.subscribe(open);
    const changed = runtime.binding.displayedChanged.subscribe(dismiss);
    return () => {
      generation++;
      disconnect();
      changed();
      removeCommand();
    };
  }, [commands, runtime, t]);
  if (!dialog) return null;
  const { Dialog } = dialog;
  return <Dialog runtime={runtime} onDismiss={() => show(undefined)} />;
}
