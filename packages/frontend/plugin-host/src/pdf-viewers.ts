import type { PDFConnection } from '../types/pdf';
import { type AccessContext, openAccess } from './access-session';
import { BlockTree } from './block-tree';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import type { Host } from './host';
import type { NativePage } from './native-page';
import { pdfReadAccess } from './pdf-access';
import { drawAnnotations, markRegion, type VisibleNote } from './pdf-layers';
import { layers, visiblePage } from './pdf-position';
import { annotationsOn, type Region } from './pdf-types';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';

const viewers = new WeakMap<Host, Map<string, PDFView>>();
const layerSelector = '[data-affine-pdf-annotations]';

function identity(source: PDFConnection, page: NativePage, block: string) {
  const { model, blobId, root } = source;
  const { note, api, session } = page;
  const { store } = model;
  const row = api.blocks.get(block);
  return (
    !!blobId &&
    root.isConnected &&
    model.id === block &&
    store.id === note.id &&
    store.spaceDoc === note.body &&
    store.workspace.id === session.workspace.id &&
    store.getModelById(block) === model &&
    row?.get('sys:flavour') === 'affine:attachment' &&
    row.get('prop:sourceId') === blobId &&
    row.get('prop:type') === 'application/pdf' &&
    api.isReachable(block)
  );
}

type Owner = {
  id: string;
  active: () => boolean;
  close: () => void;
  access: ReturnType<typeof pdfReadAccess>;
};

/** A single mounted page scroller or embedded preview. The same file can
 * appear in two panes, in two attachments or even in different workspaces. */
export class PDFView {
  readonly id = crypto.randomUUID();
  readonly end = new AbortController();
  private readonly owners = new Map<string, Owner>();
  private observer?: MutationObserver;
  private queued = false;
  private flash?: { plugin: string; clear: () => void };
  private sequence = 0;

  constructor(readonly source: PDFConnection) {}

  matches(page: NativePage, block: string) {
    return (
      !this.end.signal.aborted &&
      identity(this.source, page, block) &&
      !this.source.root.closest('[inert], [hidden], [aria-hidden=true]') &&
      !!this.source.viewport()?.isConnected
    );
  }

  viewerId(plugin: string) {
    const owner = this.owners.get(plugin);
    if (!owner) return;
    if (owner.active()) return owner.id;
    owner.close();
    return;
  }

  access(plugin: string) {
    const owner = this.owners.get(plugin);
    if (!owner?.active()) throw stale();
    return owner.access;
  }

  private readonly render = () => {
    this.queued = false;
    const { source } = this;
    if (this.end.signal.aborted) return;
    for (const layer of layers(source, false)) {
      const index = Number(layer.dataset.affinePdfAnnotations);
      const size = source.pages[index];
      if (!size) continue;
      const notes: VisibleNote[] = [];
      for (const [plugin, owner] of this.owners) {
        if (!owner.active()) {
          owner.close();
          continue;
        }
        if (!owner.access.ready()) continue;
        try {
          const { model, blobId } = source;
          for (const entry of annotationsOn(
            model.store.spaceDoc,
            plugin,
            model.id,
            blobId,
            index,
            size
          ))
            notes.push({ ...entry, plugin });
        } catch {
          owner.close();
        }
      }
      drawAnnotations(layer, size, notes);
    }
  };

  private readonly refresh = () => {
    if (this.queued || this.end.signal.aborted) return;
    this.queued = true;
    queueMicrotask(this.render);
  };

  /** Once a plugin looks at this viewer, keep its highlights in sync until
   * the viewer, account, permission, document or extension stops being valid. */
  async watch(context: AccessContext, page: NativePage) {
    const { entry, host } = context;
    const plugin = entry.manifest.id;
    const prior = this.owners.get(plugin);
    if (prior?.active()) {
      await prior.access.wait(page.session.signal);
      this.refresh();
      return;
    }
    prior?.close();
    const { binding } = host;
    const { source } = this;
    const { id, body } = page.note;
    const block = source.model.id;
    const blocks = page.api.blocks;
    const end = new AbortController();
    const session = openAccess(
      context,
      page.session.workspace,
      ['notes.read', 'pdf.read'],
      AbortSignal.any([end.signal, this.end.signal]),
      true
    );
    const { signal, workspace, core } = session;
    const stops: (() => void)[] = [];
    const track = (stop: () => void) => {
      if (signal.aborted) stop();
      else stops.push(stop);
    };
    const close = () => {
      if (end.signal.aborted) return;
      signal.removeEventListener('abort', close);
      end.abort();
      session.dispose();
      while (stops.length) stops.pop()?.();
      if (this.owners.get(plugin)?.close === close) {
        this.owners.delete(plugin);
        if (this.flash?.plugin === plugin) this.flash.clear();
        if (!this.owners.size) {
          this.observer?.disconnect();
          this.observer = undefined;
        }
      }
      this.refresh();
    };
    const active = () => {
      try {
        session.validate();
        const store = source.model.store;
        const row = blocks.get(block);
        const tree = BlockTree.of(blocks);
        return (
          isEnabled(entry.status) &&
          host.entries.get(plugin) === entry &&
          source.root.isConnected &&
          body === workspace.docCollection.docs.get(id)?.spaceDoc &&
          binding.hasDocument(id) &&
          !workspace.docCollection.meta?.getDocMeta(id)?.trash &&
          !isDenied(binding, workspace, id) &&
          store.getModelById(block) === source.model &&
          row?.get('sys:flavour') === 'affine:attachment' &&
          row.get('prop:sourceId') === source.blobId &&
          row.get('prop:type') === 'application/pdf' &&
          !!tree.page &&
          tree.isIn(block, tree.page)
        );
      } catch {
        return false;
      }
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      if (!active()) throw stale();
      const access = pdfReadAccess(session, id, this.refresh, close);
      this.owners.set(plugin, {
        id: crypto.randomUUID(),
        close,
        active,
        access,
      });
      const update = () => (active() ? this.refresh() : close());
      body.on('update', update);
      track(() => body.off('update', update));
      if (binding.access) track(binding.access.watch(id));
      track(binding.accessChanged.subscribe(update));
      track(
        binding.changes.subscribe(change => {
          if (change.docId !== id) return;
          if (change.kind === 'access') close();
          else update();
        })
      );
      if (!core.local) {
        globalThis.addEventListener?.('offline', close);
        track(() => globalThis.removeEventListener?.('offline', close));
        track(
          core.access.watchDocumentAccess(id, access.refresh, close, close)
        );
        access.refresh();
      }
      await access.wait(page.session.signal);
      if (!active()) throw stale();
      if (!this.observer) {
        this.observer = new MutationObserver(changes => {
          if (
            changes.some(change =>
              [...change.addedNodes].some(
                node =>
                  node.nodeType === 1 &&
                  ((node as Element).matches(layerSelector + ',canvas') ||
                    (node as Element).querySelector(layerSelector))
              )
            )
          )
            this.refresh();
        });
        this.observer.observe(source.root, { childList: true, subtree: true });
      }
      this.refresh();
    } catch (error) {
      close();
      throw error;
    }
  }

  start(sequence: number, page: number) {
    if (sequence <= this.sequence) throw stale();
    this.sequence = sequence;
    this.flash?.clear();
    this.source.go(page);
    return () => {
      if (this.sequence !== sequence || this.end.signal.aborted) throw stale();
    };
  }

  indicate(plugin: string, page: number, region: Region, check: () => void) {
    const item = visiblePage(this.source, page);
    const viewport = this.source.viewport();
    if (!item || !viewport) throw stale();
    const { layer, size } = item;
    const visible = (box: Region) =>
      box.x < region.x + region.width &&
      box.x + box.width > region.x &&
      box.y < region.y + region.height &&
      box.y + box.height > region.y;
    check();
    const marker = markRegion(layer, size, region);
    try {
      if (!visible(item.visible)) {
        marker.scrollIntoView({
          block: 'center',
          inline: 'nearest',
          behavior: 'instant',
        });
        check();
        const now = visiblePage(this.source, page);
        if (!now || now.layer !== layer || !visible(now.visible))
          throw new PluginError(
            'unavailable',
            'PDF region is outside the visible page'
          );
      }
    } catch (error) {
      marker.remove();
      throw error;
    }
    marker.dataset.pdfRegion = '';
    marker.style.boxShadow = 'inset 0 0 0 3px #1872ca';
    const clear = () => {
      clearTimeout(timer);
      marker.remove();
      this.flash = undefined;
    };
    const timer = setTimeout(clear, 1800);
    this.flash = { plugin, clear };
  }

  dispose() {
    this.end.abort(new PluginError('closed', 'PDF viewer closed'));
    this.flash?.clear();
    this.observer?.disconnect();
    for (const layer of layers(this.source, false))
      layer.querySelector(':scope > [data-pdf-notes]')?.remove();
  }
}

export function registerPDF(host: Host, connection: PDFConnection) {
  const entries = viewers.get(host) ?? new Map<string, PDFView>();
  viewers.set(host, entries);
  const view = new PDFView(connection);
  entries.set(view.id, view);
  return () => {
    if (entries.delete(view.id)) view.dispose();
  };
}

export function pdfViews(host: Host) {
  return viewers.get(host);
}
