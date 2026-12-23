import {
  type StoreExtensionContext,
  StoreExtensionProvider,
  type ViewExtensionContext,
  ViewExtensionProvider,
} from '@blocksuite/affine/ext-loader';
import { LifeCycleWatcher } from '@blocksuite/affine/std';
import type { BlockSchemaType } from '@blocksuite/affine/store';

import { canvasToolExtensions } from './canvas-toolbar';
import { editor, host } from './runtime';
import { snapshotMiddleware } from './snapshot';
import { WorkspaceBinding } from './workspace';

class PluginEditor extends LifeCycleWatcher {
  private detachEditor?: () => void;
  private detachHistory?: () => void;
  static override key = 'affine-extension-host';
  private readonly middleware = snapshotMiddleware(this.std.store.spaceDoc);

  override mounted() {
    if (host) {
      host.mountedEditors++;
    }
    this.detachEditor = editor?.mount(this.std.host);
    this.std.clipboard.use(this.middleware);
    // Joined, converted and copied blocks take their plugin data along without
    // a host too, so Undo has to cover it.
    this.detachHistory = (host?.binding ?? new WorkspaceBinding()).attach(
      this.std.store.spaceDoc,
      this.std.store.history.undoManager
    );
    this.replay = host?.replayBlocks.subscribe(() => {
      this.blocks(this.std.store.spaceDoc.getMap('blocks').keys());
    });
    host?.extensions.created.emit(this.std.host);
    const blocks = this.std.store.spaceDoc.getMap('blocks');
    this.blocks(blocks.keys());
    this.stopObserving = host?.binding.whileObserving(() => {
      blocks.observe(this.changed);
      return () => blocks.unobserve(this.changed);
    });
  }

  private readonly changed = (event: { keysChanged: Set<string> }) =>
    this.blocks(event.keysChanged);
  private replay?: () => void;
  private stopObserving?: () => void;

  private blocks(ids: Iterable<string>) {
    if (!host) {
      return;
    }
    const flavours = new Set<string>();
    const blocks = this.std.store.spaceDoc.getMap('blocks');
    for (const id of ids) {
      const block = blocks.get(id) as
        | { get?: (key: string) => unknown }
        | undefined;
      const flavour = block?.get?.('sys:flavour');
      if (typeof flavour === 'string') {
        flavours.add(flavour);
      }
    }
    for (const flavour of flavours) {
      host?.fire('onBlock:' + flavour).catch(console.error);
    }
  }

  override unmounted() {
    this.detachEditor?.();
    this.replay?.();
    this.detachHistory?.();
    if (host) {
      host.mountedEditors--;
    }
    this.stopObserving?.();
    this.std.clipboard.unuse(this.middleware);
  }
}

function bridge(
  context: ViewExtensionContext | StoreExtensionContext,
  kind: 'views' | 'stores'
) {
  const runtime = host;
  if (!runtime) {
    return;
  }
  // AFFiNE reuses spec arrays, including between different editor hosts.
  // Resolve the registry at DI construction, so a cached array can neither
  // miss a later registration nor reinstall a disposed extension.
  const scope = context.scope;
  context.register({
    setup: di => runtime.extensions.applyExtensions(di, kind, scope),
  });
}

export class PluginViewBridge extends ViewExtensionProvider {
  override setup(context: ViewExtensionContext) {
    // Copied blocks carry their plugin data in safe mode and default builds
    // too, and Undo covers it. Without a host this does nothing else.
    context.register(PluginEditor);
    if (host?.entries.size && !context.scope.startsWith('preview')) {
      context.register({ setup: di => editor?.setup(di) });
      if (this.isEdgeless(context.scope)) {
        canvasToolExtensions(host.binding.tools).forEach(extension =>
          context.register(extension)
        );
      }
    }
    bridge(context, 'views');
  }
}

export class PluginStoreBridge extends StoreExtensionProvider {
  override setup(context: StoreExtensionContext) {
    bridge(context, 'stores');
  }
}

export function pluginSchemas(): BlockSchemaType[] {
  return Array.from(host?.extensions.schemas.values() ?? []);
}
