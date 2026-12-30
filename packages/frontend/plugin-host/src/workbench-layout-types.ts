export type NativePane = {
  id: string;
  path: string;
  key?: string;
  active: boolean;
  position: number;
  fraction?: number;
};
export type NativeTab = {
  id: string;
  active: boolean;
  pinned: boolean;
  position: number;
  panes: NativePane[];
};
export type NativeLayout = { desktop: boolean; tabs: NativeTab[] };
export type LayoutOperation =
  | { kind: 'focus' | 'close' | 'split'; id: string }
  | { kind: 'move'; id: string; before: string | null }
  | { kind: 'resize'; id: string; fraction: number }
  | {
      kind: 'tab';
      action:
        | { kind: 'focus' | 'close'; id: string }
        | { kind: 'move'; id: string; nextTo: string; edge: 'left' | 'right' };
    };

export interface LayoutAdapter {
  capture(signal: AbortSignal): Promise<NativeLayout>;
  check(): void;
  watch(changed: () => void): () => void;
  apply(
    action: LayoutOperation,
    validate: () => void,
    dispatch: () => void
  ): Promise<void>;
}
export type Destination = 'document' | 'all' | 'trash' | 'tags' | 'collections';
export type Pane = {
  id: string;
  kind: Destination;
  docId?: string;
  active: boolean;
  fraction?: number;
};
export type Tab = {
  id: string;
  active: boolean;
  pinned: boolean;
  panes: Pane[];
};
export type Layout = { version: string; desktop: boolean; tabs: Tab[] };
