import { I18n } from '@affine/i18n';
import { html } from 'lit';
import { createRef, ref } from 'lit/directives/ref.js';

import type {
  ActivePeekView,
  PeekViewEntity,
} from '../../core/src/modules/peek-view/entities/peek-view';
import { PluginError } from './errors';
import type { PreviewReason } from './native-preview-access';
import type { RecordPreview } from './native-preview-record';
import { keepPreviewSelection } from './native-preview-selection';
import type { PreviewTarget } from './native-preview-target';
import type { ReadableNote } from './note-reader';
import type { OutlineRow } from './outline-index';
import { revealMountedSection, waitForView } from './outline-view';
import type { WorkspaceBinding } from './workspace';

const busy = () => new PluginError('busy', 'Close the current preview first');
const changed = () => new PluginError('closed', 'Preview changed');
type Request = {
  id: string;
  target: PreviewTarget;
  owner: string;
  note?: ReadableNote;
  card?: RecordPreview;
  row?: Pick<OutlineRow, 'id' | 'ancestors'>;
  check: () => void;
  signal: AbortSignal;
};

function recordTemplate(card: RecordPreview, owner: string, label: string) {
  const marker = createRef<HTMLElement>();
  const template = html`
    <article
      ${ref(marker)}
      data-plugin-record-preview
      tabindex="0"
      aria-label=${label}
      style="box-sizing:border-box;overflow:auto;overflow-wrap:anywhere;block-size:100%;padding:clamp(16px,5vw,56px);overscroll-behavior:contain;color:var(--affine-text-primary-color)"
    >
      <div style="font-size:small;color:var(--affine-text-secondary-color)">
        ${label} · <bdi>${owner}</bdi>
      </div>
      <h2 dir="auto" style="line-height:1.35;margin-block:1em .5em">
        ${card.title}
      </h2>
      ${card.body && html`<p dir="auto" style="white-space:pre-wrap;line-height:1.65">${card.body}</p>`}
      <dl>
        ${card.details?.map(
          ({ label, value }) =>
            html`<dt
                dir="auto"
                style="margin-block-start:1.25em;font-weight:600"
              >
                ${label}
              </dt>
              <dd dir="auto" style="white-space:pre-wrap;margin-inline-start:0">
                ${value}
              </dd>`
        )}
      </dl>
    </article>
  `;
  return { template, marker };
}

/** Observe a single request by object identity. A newer native action owns
 * its own surface even if it happens to show the same note or record. */
export function createPreviewAdapter(
  peek: PeekViewEntity,
  binding: WorkspaceBinding,
  canUncover: () => boolean,
  uncover: () => void
) {
  const before = peek.active$.value;
  let info: ActivePeekView['info'] | undefined;
  let restoreSelection: (() => void) | undefined;
  const restore = () => {
    const saved = restoreSelection;
    restoreSelection = undefined;
    saved?.();
  };
  const mine = () => !!info && peek.active$.value?.info === info;
  const available = () => {
    if (peek.show$.value?.value) throw busy();
    if (before !== peek.active$.value) throw changed();
    if (!canUncover())
      throw new PluginError('unavailable', 'Close the current dialog first');
  };
  return {
    watch(end: (reason: PreviewReason) => void) {
      available();
      let shown = false;
      const active = peek.active$.subscribe(next => {
        if (info ? next?.info !== info : next !== before) end('replaced');
      });
      try {
        const visibility = peek.show$.subscribe(next => {
          if (next?.value) {
            if (mine()) shown = true;
            else end('replaced');
          } else if (shown) {
            if (mine()) restore();
            end('dismissed');
          }
        });
        return () => {
          visibility.unsubscribe();
          active.unsubscribe();
          if (mine() && peek.show$.value?.value) {
            // A caller abort can dispose this watcher before the native
            // signal listener runs. We own dismissal in that case too.
            restore();
            peek.close(false);
          }
        };
      } catch (error) {
        active.unsubscribe();
        throw error;
      }
    },
    async open({ id, target, owner, card, note, row, check, signal }: Request) {
      const previewLabel =
        target.kind === 'record' || target.kind === 'structured'
          ? I18n['com.affine.plugins.preview-record']()
          : target.kind === 'block'
            ? I18n['com.affine.plugins.preview-block']()
            : I18n['com.affine.plugins.preview-note']();
      const request = { previewLabel, previewRequestId: id };
      const rendered = card && recordTemplate(card, owner, previewLabel);
      available();
      check();
      uncover();
      available();
      check();
      if (rendered) {
        info = { ...request, type: 'template', template: rendered.template };
      } else {
        if (target.kind === 'structured') throw changed();
        info = {
          ...request,
          type: 'doc',
          docRef:
            target.kind === 'block'
              ? {
                  docId: target.docId,
                  mode: 'page',
                  blockIds: [target.blockId],
                }
              : { docId: target.docId },
        };
      }
      restoreSelection = keepPreviewSelection(binding, peek);
      await peek.open(info, undefined, signal);
      const current = () => {
        signal.throwIfAborted();
        check();
        if (!mine() || !peek.show$.value?.value) throw changed();
      };
      if (rendered) {
        const article = await waitForView(signal, () => {
          current();
          const el = rendered.marker.value;
          return el?.isConnected && el.getBoundingClientRect().height > 0
            ? el
            : undefined;
        });
        return () => {
          current();
          if (!article.isConnected || rendered.marker.value !== article)
            throw changed();
        };
      }
      if (!note || target.kind === 'structured') throw changed();
      const read = () => {
        current();
        const view = binding.view?.();
        const host = view?.host;
        if (
          !host?.isConnected ||
          host.store.spaceDoc !== note.body ||
          host.store.id !== target.docId ||
          binding.activeDocId !== target.docId ||
          host.closest<HTMLElement>('[data-plugin-doc-preview]')?.dataset
            .pluginDocPreview !== id ||
          (row && view?.mode !== 'page')
        )
          return;
        if (!host.store.readonly)
          throw new PluginError('unavailable', 'Expected a read-only preview');
        return host;
      };
      const host = await waitForView(signal, () => {
        const editor = read();
        const key = row?.id ?? editor?.store.root?.id;
        return key && editor?.view.getBlock(key)?.isConnected
          ? editor
          : undefined;
      });
      const stillHere = () => {
        if (read() !== host) throw changed();
      };
      if (row) await revealMountedSection(host, row, signal, stillHere);
      return stillHere;
    },
  };
}

export type PreviewAdapter = ReturnType<typeof createPreviewAdapter>;
