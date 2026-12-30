import { PluginError } from './errors';
import {
  assertSynchronous,
  type Disposable,
  invoke,
  type Lifetime,
} from './lifetime';
import type { Mount } from './plugin';

export type MountedView = Disposable & {
  /** Takes the next props in place. Returning false asks for a new mount. */
  update?: (props: Record<string, unknown>) => unknown;
};

export type MountContent = {
  lifetime: Lifetime;
  mount: Mount;
  /** Plain data, compared by value. Every call gets its own copy. */
  props: Record<string, unknown>;
  /**
   * What cannot be copied, such as host functions, signals and files. Passed
   * as it is and compared by identity, so keep each object while it is valid.
   */
  live?: Record<string, unknown>;
  /**
   * Plain data that only says how the place is used at the moment, such as
   * whether it is selected. A view that has no update is not started over for
   * it, and sees it the next time.
   */
  state?: Record<string, unknown>;
};

type Place = {
  /** Names this place in error messages. */
  name: string;
  /** Put a new, empty element in this place and return it. */
  open: () => HTMLElement;
  /** Remove that element. The reason is given if the view failed to mount. */
  close: (error?: unknown) => void;
  /** Accept a mount that returns nothing to dispose. */
  lenient?: boolean;
  /** Calls into the plugin, for example to measure them. */
  run?: <T>(content: MountContent, call: () => T) => T;
};

function sameLive(
  { live: a = {} }: MountContent,
  { live: b = {} }: MountContent
) {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
  );
}

const copy = ({ props, live, state }: MountContent) => ({
  ...structuredClone(props),
  ...state,
  ...live,
});

/**
 * One plugin view in one place, for every surface that takes a Mount. New
 * props go to the view's own update, which keeps its elements and so the
 * focus, caret, scroll position and typed text in them. The view starts over
 * if it has no update, refuses it or fails in it.
 */
export class MountPoint {
  private content?: MountContent;
  private key?: string;
  private state?: string;
  private current?: { view: MountedView; subscription: Disposable };

  constructor(private readonly place: Place) {}

  show(next: MountContent) {
    const previous = this.content;
    const key = JSON.stringify(next.props);
    const same =
      previous?.mount === next.mount && previous.lifetime === next.lifetime;
    const state = JSON.stringify(next.state);
    const unchanged = same && key === this.key && sameLive(previous, next);
    if (unchanged && state === this.state) {
      return;
    }
    this.content = next;
    this.key = key;
    this.state = state;
    if (unchanged && !this.current?.view.update) {
      return;
    }
    if (!same || !this.update(next)) {
      this.mount();
    }
  }

  /** Mount a view again that failed, with the same props. */
  retry() {
    if (!this.current) {
      this.mount();
    }
  }

  dispose() {
    this.content = this.key = this.state = undefined;
    this.unmount();
  }

  private run<T>(content: MountContent, call: () => T) {
    return this.place.run ? this.place.run(content, call) : call();
  }

  private update(content: MountContent) {
    const { current } = this;
    const view = current?.view;
    if (typeof view?.update !== 'function') {
      return false;
    }
    try {
      const result = this.run(content, () => view.update?.(copy(content)));
      assertSynchronous(result, `${this.place.name} update`);
      if (result !== false) {
        return true;
      }
    } catch (error) {
      content.lifetime.report(`${this.place.name} update`, error);
    }
    // An update can remove its own view, for example by disabling the plugin.
    return this.current !== current;
  }

  private mount() {
    this.unmount();
    const { content, place } = this;
    if (!content || content.lifetime.disposed) {
      return;
    }
    const { lifetime, mount } = content;
    let view: MountedView;
    try {
      // React and Lit keep state on their container. Never reuse one.
      const el = place.open();
      view = this.run(content, () => mount(el, copy(content)));
      assertSynchronous(view, place.name);
      if (typeof view?.dispose !== 'function') {
        if (!place.lenient) {
          throw new PluginError(
            'invalid',
            `${place.name} must return a disposable`
          );
        }
        view = { dispose() {} };
      }
    } catch (error) {
      lifetime.report(place.name, error);
      if (this.content === content) {
        place.close(error);
      }
      return;
    }
    // The mount may have removed or replaced itself, as above.
    if (this.content !== content || lifetime.disposed) {
      invoke(() => view.dispose(), `${place.name} cleanup failed`);
      if (this.content === content) {
        place.close();
      }
      return;
    }
    const subscription = lifetime.add(() => {
      this.current = undefined;
      try {
        view.dispose();
      } finally {
        place.close();
      }
    }, 'host:view');
    this.current = { view, subscription };
  }

  private unmount() {
    if (this.current) {
      this.current.subscription.dispose();
    } else {
      this.place.close();
    }
  }
}
