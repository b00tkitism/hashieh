// Built with the SDK's own bundler settings, so React and Lit come from the
// host. Registers blocks and an inline token; see mounts-panels.mjs for slots.
import { defineElement, mountLit, mountReact } from '@hashieh-ext/api';
import { html, LitElement } from 'lit';
import { html as staticHtml, unsafeStatic } from 'lit/static-html.js';
import { createElement as h, useEffect, useState } from 'react';

import { count, counted } from './mounts-log.mjs';

const save = (id, props) => window.save(id, props);

function ReactCard({ id, readonly, props }) {
  // Component state, as opposed to anything saved in the document.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    count('react-effect', 'mount');
    return () => count('react-effect', 'dispose');
  }, []);
  if (props.count < 0) {
    throw new Error('Negative count');
  }
  return h(
    'div',
    { className: 'react-card' },
    h('input', {
      defaultValue: props.title,
      readOnly: readonly,
      onChange: event => save(id, { title: event.target.value }),
    }),
    h('button', { onClick: () => setOpen(true) }, open ? 'opened' : 'closed'),
    h('output', null, String(props.count)),
    h(
      'div',
      { className: 'list', style: { height: 40, overflow: 'auto' } },
      h('div', { style: { height: 400 } })
    )
  );
}

class Badge extends LitElement {
  static properties = { value: { type: Number } };
  render() {
    return html`<output>${this.value}</output>`;
  }
}
const badge = unsafeStatic(defineElement(Badge));

class LitCard extends LitElement {
  static properties = {
    props: { attribute: false },
    readonly: { type: Boolean },
  };
  createRenderRoot() {
    return this;
  }
  render() {
    return staticHtml`<div class="lit-card">
      <input
        .value=${this.props.title}
        ?readonly=${this.readonly}
        @input=${event => save(this.id, { title: event.target.value })}
      />
      <${badge} .value=${this.props.count}></${badge}>
      <div class="list" style="height:40px;overflow:auto">
        <div style="height:400px"></div>
      </div>
    </div>`;
  }
}

const plain = (el, { props }) => {
  el.innerHTML = '<input class="plain-card">';
  el.firstChild.value = `${props.title}:${props.count}`;
  return { dispose: () => el.replaceChildren() };
};

// A count of 1 refuses the update, 2 breaks it and 3 breaks mounting too.
const fragile = (el, { props }) => {
  if (props.count === 3) {
    throw new Error('Broken mount');
  }
  const show = value => {
    el.innerHTML = '<input class="fragile-card">';
    el.firstChild.value = String(value);
  };
  show(props.count);
  return {
    update({ props: next }) {
      if (next.count === 1) {
        return false;
      }
      if (next.count > 1) {
        throw new Error('Broken update');
      }
      el.firstChild.value = String(next.count);
    },
    dispose: () => el.replaceChildren(),
  };
};

const chip = (el, attributes) => {
  const input = document.createElement('input');
  input.className = 'chip';
  const update = next => {
    input.title = next['org.example.mounts.note'];
  };
  update(attributes);
  el.append(input);
  return { update, dispose: () => input.remove() };
};

export function configure(host) {
  const defaults = { title: '', count: 0 };
  for (const [name, mount] of Object.entries({
    react: mountReact(ReactCard),
    lit: mountLit(LitCard),
    plain,
    fragile,
  })) {
    host.registerBlock({
      flavour: `org.example.mounts:${name}`,
      version: 1,
      defaults,
      mount: counted(name, mount),
    });
  }
  host.registerInline({
    name: 'org.example.mounts.chip',
    fields: ['org.example.mounts.note'],
    prefix: '[[',
    suffix: ']]',
    mount: counted('chip', chip),
  });
}
