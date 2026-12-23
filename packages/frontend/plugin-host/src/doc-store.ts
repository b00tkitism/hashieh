import type { BlockEditor } from './block-access';
import type { Workspace, WorkspaceDocument } from './workspace';

/** How long a note stays loaded after its last use, for the next edit. */
const lingering = 2000;
/** How many unused notes stay loaded that long. */
const mostIdle = 4;

type Entry = {
  workspace: Workspace;
  id: string;
  document: WorkspaceDocument;
  users: number;
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * The notes that plugins work in without showing them. The app keeps what it
 * has opened. What only plugins have loaded is freed after its last use, as
 * soon as this device has stored every change.
 */
export class ClosedNotes {
  private readonly entries = new Map<WorkspaceDocument, Entry>();
  /** Without a user, the one that waits longest first. */
  private readonly idle = new Set<Entry>();
  /**
   * Of notes that stay loaded because the app uses them. The shared data holds
   * on to the models of every editor made for it, so a new one for each edit
   * would fill the memory.
   */
  private readonly editors = new WeakMap<WorkspaceDocument, BlockEditor>();

  constructor(private readonly unloaded: (id: string) => void) {}

  /**
   * Keep a note until the returned function is called. With `load`, also load
   * it.
   */
  use(
    workspace: Workspace,
    id: string,
    document: WorkspaceDocument,
    load = false
  ) {
    let entry = this.entries.get(document);
    if (!entry) {
      entry = { workspace, id, document, users: 0 };
      this.entries.set(document, entry);
    }
    const current = entry;
    current.users++;
    clearTimeout(current.timer);
    this.idle.delete(current);
    if (load && !document.loaded) {
      if (document.loadTemporarily) {
        document.loadTemporarily();
      } else {
        document.load();
      }
    }
    let used = true;
    return () => {
      if (used) {
        used = false;
        if (--current.users === 0) {
          this.rest(current);
        }
      }
    };
  }

  /** Changes the blocks of a note that is in use, but not in an editor. */
  editor(document: WorkspaceDocument): BlockEditor | undefined {
    const entry = this.entries.get(document);
    if (!entry || !document.loaded) {
      return undefined;
    }
    let editor = this.editors.get(document);
    if (!editor) {
      editor = document.openTemporaryStore?.();
      if (editor) {
        this.editors.set(document, editor);
      }
    }
    return editor;
  }

  /** Forget the models, such as after a failed write or for a real editor. */
  close(document: WorkspaceDocument) {
    this.editors.get(document)?.store.dispose();
    this.editors.delete(document);
  }

  private rest(entry: Entry) {
    this.idle.add(entry);
    entry.timer = this.later(entry);
    for (const oldest of this.idle) {
      if (this.idle.size <= mostIdle || !this.free(oldest)) {
        break;
      }
    }
  }

  private later(entry: Entry) {
    const timer: ReturnType<typeof setTimeout> & { unref?: () => void } =
      setTimeout(() => {
        if (!this.free(entry)) {
          entry.timer = this.later(entry);
        }
      }, lingering);
    timer.unref?.();
    return timer;
  }

  /** Returns false if a change is not stored yet. */
  private free(entry: Entry) {
    const { workspace, id, document } = entry;
    if (
      document.loaded &&
      document.unload &&
      (workspace.engine.doc.localState?.(id).updating ?? true)
    ) {
      return false;
    }
    clearTimeout(entry.timer);
    this.idle.delete(entry);
    this.entries.delete(document);
    if (document.unload?.()) {
      this.close(document);
      this.unloaded(id);
    }
    return true;
  }
}
