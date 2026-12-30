import { I18n } from '@affine/i18n';
import { z } from 'zod';

import { parse, PluginError } from './errors';
import type { NativeCommandId } from './native-command-adapter';
import {
  workbenchDestination,
  type WorkbenchOperation,
  workbenchOptions,
  workbenchSidebar,
  type WorkbenchSidebarState,
} from './workbench-navigation';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

const request = z.discriminatedUnion('id', [
  z
    .object({
      id: z.literal('workbench.open.v1'),
      destination: workbenchDestination,
    })
    .strict(),
  z
    .object({
      id: z.literal('workbench.sidebar.v1'),
      sidebar: workbenchSidebar,
      visible: z.boolean(),
    })
    .strict(),
  z.object({ id: z.literal('workbench.sidebarState.v1') }).strict(),
  z.object({ id: z.literal('workbench.search.v1') }).strict(),
]);
type Request = z.infer<typeof request>;
type Options = z.infer<typeof workbenchOptions>;
type Result =
  | { id: 'workbench.open.v1'; status: 'opened' }
  | { id: 'workbench.search.v1'; status: 'opened' }
  | {
      id: 'workbench.sidebar.v1';
      sidebar: z.infer<typeof workbenchSidebar>;
      visible: boolean;
    }
  | ({ id: 'workbench.sidebarState.v1' } & WorkbenchSidebarState);

function catalog(): { id: NativeCommandId; title: string }[] {
  return [
    {
      id: 'workbench.open.v1',
      title: I18n['com.affine.plugins.native-command-open'](),
    },
    {
      id: 'workbench.sidebar.v1',
      title: I18n['com.affine.plugins.native-command-sidebar'](),
    },
    {
      id: 'workbench.sidebarState.v1',
      title: I18n['com.affine.plugins.native-command-sidebar-state'](),
    },
    {
      id: 'workbench.search.v1',
      title: I18n['com.affine.plugins.native-command-search'](),
    },
  ];
}

function disabled(error: unknown) {
  if (error instanceof PluginError) {
    switch (error.code) {
      case 'permission_denied':
      case 'missing_capability':
      case 'closed':
      case 'not_found':
      case 'busy':
      case 'offline':
      case 'timeout':
      case 'unavailable':
      case 'stale':
        return {
          available: false,
          reason: error.code,
          message: I18n['com.affine.plugins.action-unavailable'](),
        } as const;
    }
  }
  throw error;
}

/** Never call commands.execute here. The identifiers in this API are fixed
 * contracts even when a palette entry is renamed, hidden or unregistered. */
export function nativeCommandsAPI(
  binding: WorkspaceBinding,
  perform: WorkbenchOperation,
  authorize: () => void
) {
  async function invoke(
    ws: WorkspaceInfo,
    raw: Request,
    options: Options,
    probe: boolean
  ) {
    authorize();
    if (
      raw &&
      typeof raw.id === 'string' &&
      !catalog().some(command => command.id === raw.id)
    )
      throw new PluginError('not_found', 'Unknown native command version');
    const action = parse<Request>(request, raw);
    const bind = binding.nativeCommand;
    if (!bind)
      throw new PluginError('unavailable', 'Native commands unavailable');
    const lane =
      action.id === 'workbench.sidebarState.v1'
        ? undefined
        : action.id === 'workbench.sidebar.v1'
          ? action.sidebar
          : 'route';
    const target =
      action.id === 'workbench.open.v1' ? action.destination : undefined;
    return perform<Result | undefined>(
      ws,
      options,
      lane,
      (view, validate, dispatch) => {
        const current = () => {
          authorize();
          validate();
          if (binding.nativeCommand !== bind)
            throw new PluginError('stale', 'Workbench changed');
        };
        current();
        const native = bind();
        const check = () => {
          current();
          native.check(action.id);
        };
        check();
        if (probe) return;
        const { id } = action;
        switch (id) {
          case 'workbench.open.v1':
            view.open(action.destination, check);
            return { id, status: 'opened' };
          case 'workbench.sidebar.v1':
            view.setSidebar(action.sidebar, action.visible, check);
            return { id, sidebar: action.sidebar, visible: action.visible };
          case 'workbench.sidebarState.v1':
            return { id, ...view.sidebars() };
          case 'workbench.search.v1':
            native.search(check, dispatch);
            return { id, status: 'opened' };
        }
      },
      target,
      probe
    );
  }

  async function run<T extends Request>(
    ws: WorkspaceInfo,
    action: T,
    input?: Options
  ): Promise<Extract<Result, { id: T['id'] }>>;
  async function run(
    ws: WorkspaceInfo,
    action: Request,
    input: Options = {}
  ): Promise<Result> {
    const options = parse<Options>(workbenchOptions, input);
    const result = await invoke(ws, action, options, false);
    if (!result)
      throw new PluginError('unavailable', 'Native command did not run');
    return result;
  }

  return {
    list() {
      authorize();
      return catalog();
    },
    async availability(
      ws: WorkspaceInfo,
      action: Request,
      input: Options = {}
    ) {
      const options = parse<Options>(workbenchOptions, input);
      try {
        await invoke(ws, action, options, true);
        return { available: true } as const;
      } catch (error) {
        options.signal?.throwIfAborted();
        return disabled(error);
      }
    },
    run,
  };
}
