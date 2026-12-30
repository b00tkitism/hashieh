// Core consumes the declarations to avoid a project-reference cycle. Check
// each entry against its consumer-facing contract when typechecking the host.
import type { Workspace as AppWorkspace } from '../../core/src/modules/workspace';
import * as ai from '../src/ai-bridge';
import * as desktop from '../src/desktop';
import * as renderer from '../src/index';
import * as preload from '../src/preload';
import * as search from '../src/search';
import * as snapshot from '../src/snapshot';
import type { Workspace } from '../src/workspace';
import type * as AI from '../types/ai';
import type * as Desktop from '../types/desktop';
import type * as Renderer from '../types/index';
import type * as Preload from '../types/preload';
import type * as Search from '../types/search';
import type * as Snapshot from '../types/snapshot';

desktop satisfies typeof Desktop;
ai satisfies typeof AI;
preload satisfies typeof Preload;
renderer satisfies typeof Renderer;
search satisfies typeof Search;
snapshot satisfies typeof Snapshot;

// Structural assignment alone accepts missing optional parameters. Exercise
// the declarations as the workbench does when it mounts a nested main view.
declare const bridge: typeof Renderer;
declare const route: NonNullable<ReturnType<typeof bridge.readPluginViewPath>>;
declare const view: Parameters<typeof bridge.PluginView>[0];
bridge.pluginViewPath(route.pluginId, route.id, route.params, route.path);
view.onParams(route.params, 'push', view.path);
view.block?.(closing => closing !== true);

// The runtime casts AFFiNE's workspace, and some members are optional because
// older stores lack them. A renamed barrier or state must not go unnoticed.
type Complete<T> = T extends (...args: never[]) => unknown
  ? T
  : { [K in keyof T]-?: T[K] };
type Engine = Workspace['engine'];
declare const app: AppWorkspace;
app satisfies Workspace;
app.engine.doc satisfies Complete<Engine['doc']>;
app.engine.blob satisfies Complete<Engine['blob']>;
