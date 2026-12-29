import { useEffect, useRef, useState } from 'react';

import { errorText } from './errors';
import { MountPoint } from './mount';
import { isEnabled, type SlotRegistration } from './plugin';
import { host, usePluginRevision } from './runtime';
import { sidebarRegistry } from './sidebar-tree';
import { SidebarTrees } from './sidebar-tree-view';

function SlotMount({
  entry,
  props,
}: {
  entry: SlotRegistration;
  props: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const point = useRef<MountPoint>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      return;
    }
    const mounted = new MountPoint({
      name: 'Slot mount',
      // Slots have always accepted such mounts.
      lenient: true,
      open: () => {
        const container = document.createElement('div');
        el.replaceChildren(container);
        return container;
      },
      close: reason => {
        el.replaceChildren();
        setError(reason ? errorText(reason) : '');
      },
    });
    point.current = mounted;
    return () => mounted.dispose();
  }, [entry]);
  useEffect(() => {
    point.current?.show({
      lifetime: entry.owner.lifetime,
      mount: entry.fn,
      props: JSON.parse(props),
    });
  }, [entry, props]);
  return (
    <>
      <div
        ref={ref}
        className="affine-ext-slot"
        style={{ display: 'contents' }}
      />
      {error && (
        <aside role="alert">
          {entry.owner.manifest.name}: {error}
        </aside>
      )}
    </>
  );
}

export function PluginSlot({
  id,
  owner,
  only,
  ...props
}: {
  id: string;
  owner?: string;
  /** One entry, by the ID in its owner's manifest. */
  only?: string;
  [key: string]: unknown;
}) {
  const version = usePluginRevision();
  useEffect(() => {
    host?.fire('onSlot:' + id, owner).catch(console.error);
  }, [id, owner, version]);
  if (!host) {
    return null;
  }
  return (
    <>
      {id === 'app.sidebar' && !owner && !only && <SidebarTrees host={host} />}
      {[...host.slots].map(([key, entry]) =>
        entry.slot === id &&
        (!owner || entry.owner.manifest.id === owner) &&
        (!only || key === `${owner}/${only}`) ? (
          <SlotMount key={key} entry={entry} props={JSON.stringify(props)} />
        ) : null
      )}
    </>
  );
}

export function usePluginSlot(id: string) {
  usePluginRevision();
  if (
    id === 'app.sidebar' &&
    host &&
    !host.isShared &&
    sidebarRegistry(host).trees.size
  )
    return true;
  return (
    !!host &&
    [...host.entries.values()].some(
      entry =>
        isEnabled(entry.status) &&
        entry.manifest.contributes.slots.some(s => s.slot === id)
    )
  );
}
