import { I18n } from '@affine/i18n';

import type { PluginAIComposer } from '../types/ai';
import {
  aiInterfaceFailure,
  type AIInterfaceItem,
  aiInterfaceItems,
  type AIInterfacePreview,
  aiInterfaceRegistry,
  selectAIInterface,
} from './ai-interface';
import type { Host } from './host';
import { Lifetime } from './lifetime';
import { notify, ui } from './ui';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const element = document.createElement(tag);
  if (text !== undefined) {
    element.dir = 'auto';
    element.textContent = text;
  }
  return element;
}
function button(label: string, run: () => void) {
  const control = node('button', label);
  control.type = 'button';
  control.className = 'ext-button';
  control.style.minHeight = '44px';
  control.style.height = 'auto';
  control.style.whiteSpace = 'normal';
  control.style.overflowWrap = 'anywhere';
  control.onclick = event => {
    if (event.isTrusted && !control.disabled) run();
  };
  return control;
}

function status(error: unknown) {
  return I18n[`com.affine.plugins.ai-interface.${aiInterfaceFailure(error)}`]();
}

function preview(value: AIInterfacePreview) {
  const region = node('section');
  region.tabIndex = 0;
  region.style.whiteSpace = 'pre-wrap';
  region.style.overflowWrap = 'anywhere';
  region.style.overflow = 'auto';
  region.style.minHeight = '64px';
  region.style.flex = '1 1 auto';
  region.setAttribute(
    'aria-label',
    I18n['com.affine.plugins.ai-interface.open']()
  );
  if (value.kind === 'artifact') {
    region.append(node('h2', value.artifact.title));
    for (const { kind, text } of value.artifact.parts) {
      const part = node(
        kind === 'heading'
          ? 'h3'
          : kind === 'quote'
            ? 'blockquote'
            : kind === 'code'
              ? 'pre'
              : 'p',
        text
      );
      part.style.whiteSpace = 'pre-wrap';
      part.style.overflowWrap = 'anywhere';
      region.append(part);
    }
  } else region.append(node('p', value.text));
  return region;
}

function owner(item: AIInterfaceItem) {
  const element = node('p');
  element.style.overflowWrap = 'anywhere';
  const id = node('bdi', item.plugin);
  id.dir = 'ltr';
  element.append(node('bdi', item.name), ' · ', id);
  return element;
}
const showing = new WeakSet<Host>();

export async function showAIInterface(host: Host, target: PluginAIComposer) {
  const entries = aiInterfaceItems(host, target.workspaceId);
  if (
    !entries.length ||
    !target.isCurrent() ||
    target.signal.aborted ||
    showing.has(host)
  )
    return;
  const lifetime = new Lifetime();
  const controller = new AbortController();
  const done = Promise.withResolvers<void>();
  let working = false;
  let handedOff = false;
  const close = () => {
    controller.abort();
    lifetime.dispose();
    done.resolve();
  };
  const leave = () => {
    if (!handedOff) close();
  };
  const stale = () => {
    if (!working) close();
  };
  const stop = aiInterfaceRegistry(host).changed.subscribe(stale);
  target.signal.addEventListener('abort', close, { once: true });
  showing.add(host);
  try {
    const panel = ui(lifetime).openPanel(
      I18n['com.affine.plugins.ai-interface.open'](),
      (body, panel) => {
        body.style.display = 'flex';
        body.style.flexDirection = 'column';
        body.style.gap = '12px';
        body.style.overflow = 'auto';
        const cancel = button(I18n['Cancel'](), close);
        const label = (title: string) => {
          const state = node('p', title);
          state.setAttribute('role', 'status');
          state.tabIndex = -1;
          body.replaceChildren(state, cancel);
          state.focus();
        };
        const activate = (item: AIInterfaceItem) => {
          if (working || controller.signal.aborted) return;
          working = true;
          label(I18n['Loading']());
          selectAIInterface(
            host,
            target,
            item,
            {
              preview: async (value, signal) => {
                signal.throwIfAborted();
                const decision = Promise.withResolvers<boolean>();
                const content = preview(value);
                const footer = node('div');
                footer.className = 'ext-footer';
                footer.append(cancel);
                if (value.kind !== 'artifact' || value.insert) {
                  const notice =
                    value.kind === 'artifact'
                      ? I18n['com.affine.plugins.ai-interface.review']()
                      : I18n['com.affine.plugins.ai-interface.draft']();
                  const add = button(
                    value.kind === 'artifact'
                      ? I18n['com.affine.plugins.ai-interface.insert']()
                      : value.kind === 'context'
                        ? I18n['com.affine.plugins.ai-interface.add-context']()
                        : I18n['com.affine.plugins.ai-interface.add-prompt'](),
                    () => {
                      if (signal.aborted) return;
                      add.disabled = true;
                      decision.resolve(true);
                    }
                  );
                  footer.append(add);
                  content.prepend(node('p', notice));
                } else cancel.textContent = I18n['com.affine.plugins.close']();
                panel.setTitle(item.title);
                body.replaceChildren(owner(item), content, footer);
                content.focus();
                return await decision.promise;
              },
              alert(code) {
                notify(I18n[`com.affine.plugins.ai-interface.${code}`](), {
                  kind: 'error',
                });
              },
              handoff() {
                handedOff = true;
                panel.dispose();
              },
            },
            controller.signal
          ).then(close, error => {
            if (
              handedOff ||
              target.signal.aborted ||
              controller.signal.aborted
            ) {
              close();
              return;
            }
            cancel.textContent = I18n['com.affine.plugins.close']();
            label(status(error));
          });
        };
        for (const kind of ['context', 'action', 'artifact'] as const) {
          const group = entries.filter(item => item.kind === kind);
          if (!group.length) continue;
          body.append(
            node('h4', I18n[`com.affine.plugins.ai-interface.${kind}`]())
          );
          for (const item of group) {
            const row = node('div');
            row.style.overflowWrap = 'anywhere';
            const select = button(item.title, () => activate(item));
            row.append(owner(item), select);
            body.append(row);
          }
        }
        return { dispose: leave };
      },
      { width: 560, presentation: 'auto' }
    );
    panel.focus();
    await done.promise;
  } finally {
    showing.delete(host);
    target.signal.removeEventListener('abort', close);
    stop();
    close();
  }
}
