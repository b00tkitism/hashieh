import { useI18n } from '@affine/i18n';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { useDropTarget } from '../../component/src/ui/dnd/drop-target';
import type { AffineDNDData } from '../../core/src/types/dnd';
import { Glyph } from './glyph';
import type { Host } from './host';
import {
  type SidebarIntent,
  sidebarRegistry,
  type SidebarTreeView,
} from './sidebar-tree';
import { canDropItem, type SidebarItem } from './sidebar-tree-model';
import { sidebarTreeStyle } from './sidebar-tree-style';

type Pick = { tree: SidebarTreeView; source: SidebarItem; drag: boolean };
type State = {
  tree: SidebarTreeView;
  more?: SidebarItem;
  show(item?: SidebarItem): void;
  pick?: Pick;
  choose(source?: SidebarItem, drag?: boolean): void;
  run(item: SidebarItem, intent: SidebarIntent): void;
};

// The native adapter accepts only internal note drag sources. Never read a
// browser dataTransfer, pass through a label or convert a URL into a note.
function NoteTarget({
  state,
  item,
  children,
}: {
  state: State;
  item: SidebarItem;
  children: ReactNode;
}) {
  const { tree, run } = state;
  const { dropTargetRef } = useDropTarget<AffineDNDData>(
    () => ({
      allowExternal: false,
      dropEffect: 'link',
      canDrop({ source }) {
        const { entity, from } = source.data;
        return (
          source.element.isConnected &&
          !!from &&
          from.at !== 'external' &&
          entity?.type === 'doc' &&
          tree.canUseNote(item, entity.id)
        );
      },
      onDrop({ source }) {
        const { entity, from } = source.data;
        if (
          source.element.isConnected &&
          from &&
          from.at !== 'external' &&
          entity?.type === 'doc' &&
          tree.canUseNote(item, entity.id)
        )
          run(item, { kind: 'note', docId: entity.id, current: false });
      },
    }),
    [tree, item, run]
  );
  return <div ref={dropTargetRef}>{children}</div>;
}

function Entry({ item, state }: { item: SidebarItem; state: State }) {
  const { tree, pick, run, choose, show } = state;
  const t = useI18n();
  const id = useId();
  const [over, setOver] = useState(false);
  const expanded = !!item.children.length && tree.open(item);
  const open = state.more === item;
  const picked = pick?.source === item;
  const drop = canDropItem(pick?.source, item);
  const commands = !!(item.actions.length || item.dropNote);
  const current = open && item.dropNote && tree.currentNote(item);
  const moreLabel =
    t['com.affine.plugins.sidebar-actions']() + ' · ' + item.label;
  const pickLabel =
    (picked
      ? t['com.affine.plugins.sidebar-cancel']()
      : t['com.affine.plugins.sidebar-pick']()) +
    ' · ' +
    item.label;
  const dropLabel = t['com.affine.plugins.sidebar-drop']() + ' · ' + item.label;
  const toggle = () => tree.toggle(item);
  const toggleMore = () => show(open ? undefined : item);
  const target = () => {
    if (pick && drop) run(item, { kind: 'drop', source: pick.source });
  };
  const main = () => {
    if (item.command) run(item, { kind: 'open' });
    else if (item.children.length) toggle();
    else if (commands) toggleMore();
    else if (item.draggable) choose(picked ? undefined : item);
  };
  const arrow = (
    <span className="ext-tree-arrow">
      <Glyph path={expanded ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />
    </span>
  );
  const primary = useRef<HTMLButtonElement>(null);
  const secondary = useRef<HTMLButtonElement>(null);
  const action = (intent: SidebarIntent) => {
    (secondary.current ?? primary.current)?.focus({ preventScroll: true });
    run(item, intent);
  };
  const row = (
    <div
      className="ext-tree-row"
      data-over={!!pick?.drag && drop && over}
      onDragOver={event => {
        if (!pick?.drag || !drop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={event => {
        setOver(false);
        if (!pick?.drag || !drop) return;
        event.preventDefault();
        event.stopPropagation();
        target();
      }}
    >
      {item.command && !!item.children.length && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? id : undefined}
          aria-label={item.label}
          onClick={toggle}
        >
          {arrow}
        </button>
      )}
      <button
        type="button"
        className="ext-tree-main"
        data-tree-main={item.id}
        ref={primary}
        aria-expanded={
          !item.command && item.children.length ? expanded : undefined
        }
        aria-controls={!item.command && expanded ? id : undefined}
        disabled={
          !item.command && !item.children.length && !commands && !item.draggable
        }
        onClick={main}
      >
        {!item.command && !!item.children.length && arrow}
        {item.icon && <Glyph path={item.icon} />}
        <bdi className="ext-tree-name">{item.label}</bdi>
        {item.count !== undefined && (
          <bdi className="ext-tree-count">
            {item.count.toLocaleString(
              document.documentElement.lang || undefined
            )}
          </bdi>
        )}
        {item.badge && <bdi className="ext-tree-badge">{item.badge}</bdi>}
      </button>
      {item.draggable && (
        <button
          type="button"
          data-tree-pick
          draggable
          onDragStart={event => {
            event.dataTransfer.setData(
              'application/x-affine-sidebar-item',
              'item'
            );
            event.dataTransfer.effectAllowed = 'copy';
            choose(item, true);
          }}
          onDragEnd={() => choose()}
          aria-label={pickLabel}
          title={pickLabel}
          aria-pressed={picked}
          onClick={() => choose(picked ? undefined : item)}
        >
          <Glyph path="M8 5h.2M16 5h.2M8 12h.2M16 12h.2M8 19h.2M16 19h.2" />
        </button>
      )}
      {commands && (
        <button
          type="button"
          data-tree-more
          aria-label={moreLabel}
          title={moreLabel}
          ref={secondary}
          aria-expanded={open}
          aria-controls={open ? id + '-actions' : undefined}
          onClick={toggleMore}
        >
          <Glyph path="M5 12h.2M12 12h.2M19 12h.2" />
        </button>
      )}
      {drop && !pick?.drag && (
        <button
          type="button"
          data-tree-drop
          aria-label={dropLabel}
          title={dropLabel}
          onClick={() => {
            primary.current?.focus({ preventScroll: true });
            target();
          }}
        >
          <Glyph path="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />
        </button>
      )}
    </div>
  );
  return (
    <li data-tree-item={item.id}>
      {item.dropNote ? (
        <NoteTarget item={item} state={state}>
          {row}
        </NoteTarget>
      ) : (
        row
      )}
      {open && (
        <div
          id={id + '-actions'}
          className="ext-tree-actions"
          role="group"
          aria-label={moreLabel}
        >
          {item.actions.map(({ command, title }) => (
            <button
              type="button"
              key={command}
              onClick={() => action({ kind: 'action', command })}
            >
              <bdi>{title}</bdi>
            </button>
          ))}
          {item.dropNote && (
            <button
              type="button"
              data-tree-note
              disabled={!current}
              onClick={() => {
                if (current)
                  action({ kind: 'note', docId: current, current: true });
              }}
            >
              {t['com.affine.plugins.sidebar-current-note']()}
            </button>
          )}
        </div>
      )}
      {expanded && (
        <ul id={id}>
          {item.children.map(child => (
            <Entry key={child.id} item={child} state={state} />
          ))}
        </ul>
      )}
    </li>
  );
}

// Preserve native Tab order for every action. Arrow keys move among visible
// entries and expand toward the reading direction, including right-to-left.
function navigate(event: KeyboardEvent<HTMLElement>, tree: SidebarTreeView) {
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing
  )
    return;
  const target = event.target;
  const root = event.currentTarget;
  if (!(target instanceof HTMLButtonElement) || !target.dataset.treeMain)
    return;
  const buttons = Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-tree-main]:enabled')
  );
  const position = buttons.indexOf(target);
  if (position < 0) return;
  const forward =
    getComputedStyle(root).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
  const find = (nodes: SidebarItem[]): SidebarItem | undefined => {
    for (const node of nodes) {
      if (node.id === target.dataset.treeMain) return node;
      const child = find(node.children);
      if (child) return child;
    }
    return;
  };
  let next: HTMLButtonElement | undefined;
  switch (event.key) {
    case 'ArrowDown':
      next = buttons[position + 1];
      break;
    case 'ArrowUp':
      next = buttons[position - 1];
      break;
    case 'Home':
      next = buttons[0];
      break;
    case 'End':
      next = buttons.at(-1);
      break;
    case 'ArrowLeft':
    case 'ArrowRight': {
      const item = find(tree.items);
      if (!item) return;
      const hasChildren = item.children.length > 0;
      const open = hasChildren && tree.open(item);
      if (event.key === forward) {
        if (open) next = buttons[position + 1];
        else if (hasChildren) tree.toggle(item);
      } else if (open) tree.toggle(item);
      else
        next = buttons.find(
          button => button.dataset.treeMain === item.parent?.id
        );
      break;
    }
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  next?.focus();
}

function Tree({ tree }: { tree: SidebarTreeView }) {
  const t = useI18n();
  const root = useRef<HTMLElement>(null);
  const title = useId();
  const [picked, setPicked] = useState<Pick>();
  const [more, setMore] = useState<SidebarItem>();
  const [message, setMessage] = useState('');
  // A collapsed branch or an update invalidates a choice even if the same
  // ID becomes visible again before the user visits a destination.
  const pick =
    picked?.tree === tree && tree.visible(picked.source) ? picked : undefined;
  if (picked && !pick) setPicked(undefined);
  if (more && !tree.visible(more)) setMore(undefined);
  const choose = (source?: SidebarItem, drag = false) => {
    setPicked(source ? { tree, source, drag } : undefined);
    setMore(undefined);
    setMessage('');
  };
  const cancel = () => {
    const active = root.current;
    const source = active?.querySelector<HTMLButtonElement>(
      '[data-tree-pick][aria-pressed=true],[data-tree-more][aria-expanded=true]'
    );
    choose();
    source?.focus();
  };
  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    const reset = () => {
      setPicked(undefined);
      setMore(undefined);
      setMessage('');
    };
    dialog?.addEventListener('close', reset);
    return () => dialog?.removeEventListener('close', reset);
  }, []);
  const state: State = {
    tree,
    more,
    pick,
    choose,
    show: setMore,
    run(item, intent) {
      setPicked(undefined);
      setMore(undefined);
      setMessage('');
      tree
        .send(item, intent)
        .then(() => {
          if (intent.kind === 'drop' || intent.kind === 'note')
            setMessage(t['com.affine.plugins.sidebar-dropped']());
        })
        .catch(() => setMessage(t['com.affine.plugins.action-unavailable']()));
    },
  };
  return (
    <nav
      className="ext-sidebar-tree"
      data-sidebar-tree={tree.id}
      data-tree-owner={tree.owner}
      ref={root}
      aria-labelledby={title}
      onKeyDown={event => {
        if (event.key === 'Escape' && (pick || more)) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        } else navigate(event, tree);
      }}
    >
      <h4 id={title}>
        <bdi>{tree.label}</bdi>
        <small dir="ltr">{tree.owner}</small>
      </h4>
      <div className="ext-tree-status">
        <span role="status">
          {pick ? t['com.affine.plugins.sidebar-picked']() : message}
        </span>
        {pick && !pick.drag && (
          <button type="button" onClick={cancel}>
            {t['com.affine.plugins.sidebar-cancel']()}
          </button>
        )}
      </div>
      <ul>
        {tree.items.map(item => (
          <Entry key={item.id} state={state} item={item} />
        ))}
      </ul>
    </nav>
  );
}

export function SidebarTrees({ host }: { host: Host }) {
  const registry = sidebarRegistry(host);
  useSyncExternalStore(
    registry.changed.subscribe,
    registry.snapshot,
    registry.snapshot
  );
  if (!registry.trees.size || host.isShared) return null;
  return (
    <>
      <style>{sidebarTreeStyle}</style>
      {[...registry.trees].map(([key, tree]) => (
        <Tree tree={tree} key={key} />
      ))}
    </>
  );
}
