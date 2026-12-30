import type { ReadonlyReason, Workspace, WorkspaceBinding } from './workspace';

type View<Provider> = {
  provider: Provider;
  workspace: Workspace;
  id: string;
  readonly: boolean;
  reason?: ReadonlyReason;
  /** Opened over the page, such as a peek view. It covers all other views. */
  overlay: boolean;
};

// The notes on screen that can be the active one. Plugins see the topmost.
// Closing a peek view makes the note behind it active again.
export class ActiveViews<Provider> {
  private readonly views: View<Provider>[] = [];

  constructor(
    private readonly binding: WorkspaceBinding,
    private readonly switched: () => void
  ) {}

  get current() {
    return this.views.findLast(view => view.overlay) ?? this.views.at(-1);
  }

  show(options: View<Provider>) {
    const view = { ...options };
    const { binding } = this;
    this.views.push(view);
    if (this.current === view) {
      binding.set(view.workspace, view.id, view.readonly, view.reason);
      this.switched();
    }
    return {
      setReadonly: (value: boolean, reason?: ReadonlyReason) => {
        view.readonly = value;
        view.reason = reason;
        if (this.current === view) {
          if (binding.policy && binding.displayedWorkspace === view.workspace)
            binding.set(view.workspace, view.id, value, reason);
          else {
            binding.readOnlyReason = reason;
            binding.readOnly = value;
          }
        }
      },
      dispose: () => {
        const index = this.views.indexOf(view);
        if (index === -1) {
          return;
        }
        const active = this.current === view;
        this.views.splice(index, 1);
        if (!active) {
          return;
        }
        const next = this.current;
        if (next && next.workspace === binding.displayedWorkspace) {
          binding.set(next.workspace, next.id, next.readonly, next.reason);
        } else if (binding.displayedDocId === view.id) {
          binding.set(binding.displayedWorkspace);
        }
        this.switched();
      },
    };
  }
}
