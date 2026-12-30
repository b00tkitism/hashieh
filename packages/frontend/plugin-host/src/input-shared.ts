import type { EditorHost } from '@blocksuite/affine/std';

import type { Caret } from './caret';
import type { documentHandle } from './doc-handle';
import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import type { Place } from './selection';
import type { Target } from './targets';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

export type DocHandle = ReturnType<typeof documentHandle>;

/** What the hooks need from the editors on the page. See EditorBridge. */
export type Page = {
  /** The note that gets the input. None for fields, titles and previews. */
  noteOf(event: Event): EditorHost | undefined;
  /** The note under the pointer. */
  noteUnder(event: Event): EditorHost | undefined;
  /** The note with the focus, or else the one that was used last. */
  current(): EditorHost | undefined;
  hasFocus(note: EditorHost): boolean;
  /** Whether the note may take the caret: no other field has it. */
  canReturn(note: EditorHost): boolean;
  selected(note: EditorHost): Target[];
  /** While an input method composes, only with `composed`. */
  caret(
    note: EditorHost,
    composed?: boolean
  ): (Caret & { at: Target }) | undefined;
  /** What would receive something that is dropped at a point. */
  under(note: EditorHost, x: number, y: number): Target | undefined;
  select(note: EditorHost, places: Place[]): void;
  rects(note: EditorHost, place: Place): DOMRect[];
};

/** One plugin's registration. */
export type Owner = {
  lifetime: Lifetime;
  /** Throws if the plugin may not write now. */
  checkWrite(): void;
  /** A handle for a note that is open. */
  open(docId: string): Promise<DocHandle>;
};
export type Registered<T> = T & {
  owner: Owner;
  flavours?: string[];
  priority: number;
};

/** A place in the text of a block, in UTF-16 units. */
export type TextRange = {
  docId: string;
  blockId: string;
  flavour: string;
  offset: number;
  length: number;
};

/** Their text is in cells, and not in the block. */
export const cellFlavours = ['affine:table', 'affine:database'];

/** Code and cells only take part if a plugin names them. */
export function accepts(
  { flavours }: { flavours?: string[] },
  targets: Pick<Target, 'flavour' | 'kind'>[]
) {
  return targets.every(({ flavour, kind }) =>
    flavours
      ? flavours.includes(flavour)
      : flavour !== 'affine:code' && kind !== 'cell'
  );
}

/** For hooks that work on the own text of a block, which cells have none of. */
export function refuseCells({ flavours }: { flavours?: string[] }) {
  if (flavours?.some(flavour => cellFlavours.includes(flavour))) {
    throw new PluginError('invalid', 'Tables and databases are not supported');
  }
}

/** Highest priority first, then in the order in which they came. */
export class Ordered<T extends { priority: number }> {
  private items: T[] = [];

  add(item: T) {
    const at = this.items.findIndex(({ priority }) => priority < item.priority);
    this.items = this.items.toSpliced(at < 0 ? this.items.length : at, 0, item);
    return () => {
      this.items = this.items.filter(other => other !== item);
    };
  }

  /** Does not change when one of them is added or removed meanwhile. */
  get all(): readonly T[] {
    return this.items;
  }
}

export function checkOptions({
  flavours,
  priority = 0,
}: {
  flavours?: string[];
  priority?: number;
} = {}) {
  if (
    !Number.isFinite(priority) ||
    !(
      flavours === undefined ||
      (Array.isArray(flavours) &&
        flavours.every(flavour => typeof flavour === 'string'))
    )
  ) {
    throw new PluginError('invalid', 'Expected flavours and a priority');
  }
  return { flavours: flavours && [...flavours], priority };
}

export function checkFunction(value: unknown, name: string) {
  if (typeof value !== 'function') {
    throw new PluginError('invalid', `Expected ${name} to be a function`);
  }
}

/** Keeps the last handle, so that typing does not wait for the rights again. */
export function noteOpener(
  get: (ws: WorkspaceInfo, docId: string) => Promise<DocHandle>,
  binding: WorkspaceBinding
): Owner['open'] {
  let last: { key: string; handle: Promise<DocHandle> } | undefined;
  return async docId => {
    const { current } = binding;
    if (!current) {
      throw new PluginError('unavailable', 'No workspace');
    }
    const key = JSON.stringify([current.id, docId]);
    if (last?.key === key) {
      try {
        const handle = await last.handle;
        // Throws once the note was closed.
        void handle.canWrite;
        return handle;
      } catch {
        last = undefined;
      }
    }
    last = { key, handle: get(current, docId) };
    return last.handle;
  };
}
