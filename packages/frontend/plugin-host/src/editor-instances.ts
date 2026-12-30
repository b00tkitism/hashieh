import type { EditorHost } from '@blocksuite/affine/std';
import type * as Y from 'yjs';

import { PluginError } from './errors';
import { Signal } from './lifetime';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import type { Workspace, WorkspaceBinding } from './workspace';

export type EditorInstance = {
  instanceId: string;
  paneId: string;
  docId: string;
  role: 'editor' | 'peek' | 'preview';
  mode: 'page' | 'edgeless';
  split: boolean;
  active: boolean;
  focused: boolean;
  readonly: boolean;
  ready: boolean;
};

export type MountedEditor = {
  body: Y.Doc;
  // Re-read this instance after each asynchronous check. Never expose a
  // store, a DOM node, a workbench view ID, or a reference to a closed pane.
  snapshot: () => EditorInstance | undefined;
};

export class EditorInstances {
  private readonly mounted = new Set<MountedEditor>();
  private readonly scopes = new WeakMap<object, string>();
  private readonly paneIds = new WeakMap<object, string>();
  readonly changed = new Signal<void>();

  constructor(private readonly binding: WorkspaceBinding) {}
  configure(container: object, scope: string) {
    this.scopes.set(container, scope);
  }

  private paneId(owner: object) {
    let id = this.paneIds.get(owner);
    if (!id) {
      id = crypto.randomUUID();
      this.paneIds.set(owner, id);
    }
    return id;
  }

  attach(instance: MountedEditor) {
    this.mounted.add(instance);
    this.changed.emit();
    return () => {
      if (this.mounted.delete(instance)) this.changed.emit();
    };
  }

  mount(editor: EditorHost) {
    const scope = this.scopes.get(editor.std.container);
    if (!scope) return;
    const instanceId = crypto.randomUUID();
    const { store } = editor;
    const body = store.spaceDoc;
    const docId = store.id;
    const preview = scope.startsWith('preview-');
    const mode = scope.endsWith('edgeless') ? 'edgeless' : 'page';
    const container = editor.closest<HTMLElement>(
      '[data-affine-editor-container]'
    );
    const panel = container?.closest<HTMLElement>('[data-affine-editor-panel]');
    const peek = container?.dataset.affineEditorPeek !== undefined;
    const role = preview ? 'preview' : peek ? 'peek' : 'editor';
    const paneId = this.paneId(
      preview
        ? editor
        : peek
          ? (container ?? editor)
          : (panel ?? container ?? editor)
    );
    const changed = () => this.changed.emit();
    let alive = true;
    let ready = false;
    const detach = this.attach({
      body,
      snapshot: () => {
        if (
          !alive ||
          !editor.isConnected ||
          editor.store !== store ||
          store.spaceDoc !== body ||
          store.id !== docId
        )
          return;
        const active = editor.ownerDocument.activeElement;
        return {
          instanceId,
          paneId,
          docId,
          mode,
          role,
          ready,
          split:
            role === 'editor' && panel?.dataset.affineEditorSplit !== undefined,
          active: !preview && this.binding.view?.()?.host === editor,
          focused:
            editor.ownerDocument.hasFocus() &&
            active?.closest('editor-host') === editor,
          readonly: preview || !!store.readonly,
        };
      },
    });
    const window = editor.ownerDocument.defaultView;
    const observer =
      panel && typeof MutationObserver === 'function'
        ? new MutationObserver(changed)
        : undefined;
    if (panel)
      observer?.observe(panel, {
        attributes: true,
        attributeFilter: ['data-affine-editor-split'],
      });
    const focus = () => changed();
    editor.addEventListener('focusin', focus);
    editor.addEventListener('focusout', focus);
    window?.addEventListener('focus', focus);
    window?.addEventListener('blur', focus);
    // PluginEditor.mounted runs from connectedCallback before the root's
    // first render. A stale completion must never revive an unmounted host.
    void editor.updateComplete.then(
      () => {
        if (
          !alive ||
          !editor.isConnected ||
          !store.root ||
          !editor.std.view.getBlock(store.root.id)
        )
          return;
        ready = true;
        changed();
      },
      () => {}
    );
    return () => {
      alive = false;
      observer?.disconnect();
      editor.removeEventListener('focusin', focus);
      editor.removeEventListener('focusout', focus);
      window?.removeEventListener('focus', focus);
      window?.removeEventListener('blur', focus);
      detach();
    };
  }

  candidates(workspace: Workspace) {
    const result: EditorInstance[] = [];
    for (const editor of this.mounted) {
      const row = editor.snapshot();
      if (!row || !validId(row.docId)) continue;
      const { docId } = row;
      // Excludes chat inputs, detached stores, other workspaces and any
      // private preview whose backing document is unavailable.
      if (
        workspace.docCollection.docs.get(docId)?.spaceDoc !== editor.body ||
        !this.binding.hasDocument(docId) ||
        isDenied(this.binding, workspace, docId)
      )
        continue;
      const meta = workspace.docCollection.meta?.getDocMeta(docId);
      if (!meta || meta.trash) continue;
      if (result.length >= 512)
        throw new PluginError('limit', 'Too many open editors');
      result.push(row);
    }
    return result;
  }
}
