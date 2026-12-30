// Built like mounts-blocks.mjs. Without configure it can be turned off and on
// in a running app, and the host then imports it from a new blob URL.
import { mountLit, mountReact } from '@hashieh-ext/api';
import { html, LitElement } from 'lit';
import { createElement as h } from 'react';

import { count, counted, instance } from './mounts-log.mjs';

function ReactPanel({ docId }) {
  return h('label', { className: 'react-panel' }, docId ?? 'none', h('input'));
}

class LitPanel extends LitElement {
  static properties = { docId: { type: String } };
  render() {
    return html`<p>${instance}:${this.docId ?? 'none'}</p>
      <input />`;
  }
}

export function activate(ctx) {
  const { register } = ctx.ui.slots;
  register('mounts.react', counted('react-panel', mountReact(ReactPanel)));
  register('mounts.lit', counted('lit-panel', mountLit(LitPanel)));
  // An older plugin that never heard of update.
  register('mounts.plain', (el, { docId }) => {
    count('plain-panel', 'mount');
    el.className = 'plain-panel';
    el.textContent = docId ?? 'none';
    return { dispose: () => count('plain-panel', 'dispose') };
  });
}
