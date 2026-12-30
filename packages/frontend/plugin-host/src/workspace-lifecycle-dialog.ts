import { I18n } from '@affine/i18n';

import { Lifetime } from './lifetime';
import { type DecisionField, ui } from './ui';
import type {
  Candidate,
  Creation,
  Destination,
} from './workspace-lifecycle-adapter';

type Owner = { name: string; id: string };
type Request = { owner: Owner; signal: AbortSignal };
const controls = /[\p{Cc}\p{Bidi_Control}]/gu;
const safe = (text: string) => text.replace(controls, ' ');
export function validName(name: string) {
  return (
    typeof name === 'string' &&
    name.trim() === name &&
    name.length > 0 &&
    name.length <= 64 &&
    safe(name) === name &&
    /[^\p{White_Space}\p{Cf}]/u.test(name)
  );
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

function plugin(owner: Owner): DecisionField {
  return {
    label: I18n['com.affine.plugins.confirm.plugin'](),
    value: safe(owner.name) + ' · ' + owner.id,
  };
}

function location(site: Destination) {
  return site.cloud
    ? I18n['com.affine.plugins.workspace-cloud']() +
        ' · ' +
        site.cloud.address +
        ' · ' +
        I18n['com.affine.plugins.confirm.account']() +
        ' ' +
        safe(site.cloud.accountId)
    : I18n['com.affine.plugins.workspace-local']();
}

const description = (row: Candidate) =>
  [safe(row.name ?? ''), row.id, location(row.destination)]
    .filter(Boolean)
    .join('\n');

function button(text: string, press: () => void) {
  const item = element('button', text);
  item.className = 'ext-button';
  item.type = 'button';
  item.style.minHeight = '44px';
  item.onclick = event => {
    if (
      event.isTrusted &&
      !item.disabled &&
      item.isConnected &&
      item.closest('dialog[open]')
    )
      press();
  };
  return item;
}

function field(label: string) {
  const input = element('input');
  input.dir = 'auto';
  input.placeholder = label;
  input.setAttribute('aria-label', label);
  input.autofocus = true;
  input.autocomplete = 'off';
  input.style.cssText =
    'box-sizing:border-box;width:100%;min-height:44px;padding:8px 12px;border:1px solid var(--affine-border-color);border-radius:8px;background:var(--affine-background-primary-color);color:inherit;font:inherit';
  return input;
}

async function panel<T>(
  { owner, signal }: Request,
  title: string,
  draw: (
    body: HTMLElement,
    done: (value: T) => void,
    cancel: HTMLButtonElement
  ) => void
) {
  signal.throwIfAborted();
  const life = new Lifetime();
  try {
    return await new Promise<T | null>(resolve => {
      const shown = ui(life).openPanel(
        title,
        (body, self) => {
          body.style.cssText =
            'display:flex;flex-direction:column;gap:14px;overflow:auto;overflow-wrap:anywhere;overscroll-behavior:contain';
          const attribution = element('p');
          attribution.append(
            element('bdi', safe(owner.name)),
            ' · ',
            element('bdi', owner.id)
          );
          body.append(attribution);
          draw(
            body,
            value => {
              if (!signal.aborted) resolve(value);
              self.dispose();
            },
            button(I18n.Cancel(), self.dispose)
          );
          return { dispose: () => resolve(null) };
        },
        { width: 540 }
      );
      signal.addEventListener('abort', shown.dispose, {
        once: true,
        signal: shown.signal,
      });
      if (signal.aborted) shown.dispose();
      else shown.focus();
    });
  } finally {
    life.dispose();
  }
}

async function review(
  { owner, signal }: Request,
  title: string,
  message: string,
  fields: DecisionField[]
) {
  const life = new Lifetime();
  try {
    return await ui(life, undefined, undefined, undefined, [
      ...fields,
      plugin(owner),
    ]).confirm({
      title,
      message,
      confirmLabel: title,
      signal,
    });
  } finally {
    life.dispose();
  }
}

export {
  button as choiceButton,
  panel as choicePanel,
  field as choiceSearch,
  location as workspaceLocation,
};

export const workspaceReview = {
  choose(request: Request, rows: Candidate[], current?: Candidate) {
    return panel<Candidate>(
      request,
      current
        ? I18n['com.affine.plugins.workspace-choose']()
        : I18n['com.affine.plugins.scope.pick-source'](),
      (body, done, cancel) => {
        const input = field(I18n['com.affine.plugins.workspace-search']());
        input.type = 'search';
        const list = element('div');
        list.style.cssText =
          'display:grid;gap:8px;overflow:auto;min-block-size:96px;overscroll-behavior:contain';
        const footer = element('div');
        footer.className = 'ext-footer';
        footer.style.flexWrap = 'wrap';
        const status = element('span');
        status.setAttribute('role', 'status');
        const ordered = current
          ? [current, ...rows.filter(row => row !== current)]
          : rows;
        const size = 16;
        let page = 0;
        const previous = button(
          I18n['com.affine.plugins.workspace-previous'](),
          () => {
            page--;
            display();
          }
        );
        const next = button(I18n['com.affine.plugins.workspace-next'](), () => {
          page++;
          display();
        });
        const display = () => {
          const query = input.value.toLocaleLowerCase().trim();
          const matches = ordered.filter(row =>
            description(row).toLocaleLowerCase().includes(query)
          );
          previous.hidden = next.hidden = matches.length <= size;
          previous.disabled = !page;
          next.disabled = (page + 1) * size >= matches.length;
          status.textContent = matches.length
            ? page + 1 + ' / ' + Math.ceil(matches.length / size)
            : I18n['com.affine.plugins.workspace-empty']();
          list.replaceChildren();
          for (const row of matches.slice(page * size, (page + 1) * size)) {
            const item = button('', () => done(row));
            if (!current) item.dataset.sourceWorkspace = row.id;
            item.style.cssText =
              'display:grid;gap:4px;padding:12px;min-height:52px;height:auto;text-align:start;white-space:normal;overflow-wrap:anywhere';
            if (row.name) item.append(element('bdi', safe(row.name)));
            const id = element('bdi', row.id);
            id.dir = 'ltr';
            item.append(id, element('small', location(row.destination)));
            if (row === current)
              item.append(
                element(
                  'strong',
                  I18n['com.affine.plugins.workspace-current']()
                )
              );
            list.append(item);
          }
          list.scrollTop = 0;
        };
        input.oninput = () => {
          page = 0;
          display();
        };
        footer.append(previous, next, cancel);
        body.append(
          element(
            'p',
            current
              ? I18n['com.affine.plugins.workspace-choose-detail']()
              : I18n['com.affine.plugins.scope.source-detail']()
          ),
          input,
          status,
          list,
          footer
        );
        display();
      }
    );
  },
  draft(request: Request, destinations: Destination[]) {
    return panel<Creation>(
      request,
      I18n['com.affine.plugins.workspace-create'](),
      (body, done, cancel) => {
        const input = field(I18n['com.affine.plugins.workspace-name']());
        input.maxLength = 64;
        const label = element(
          'label',
          I18n['com.affine.plugins.workspace-name']()
        );
        label.append(input);
        const choices = element('fieldset');
        choices.style.cssText =
          'display:grid;gap:8px;border:0;min-inline-size:0;padding:0';
        choices.append(
          element('legend', I18n['com.affine.plugins.workspace-destination']())
        );
        let selected: Destination | undefined;
        const accept = button(
          I18n['com.affine.plugins.workspace-review'](),
          () => {
            if (selected && validName(input.value.trim()))
              done({ name: input.value.trim(), destination: selected });
          }
        );
        accept.className = 'ext-accept';
        const update = () => {
          accept.disabled = !selected || !validName(input.value.trim());
        };
        const radioGroup = crypto.randomUUID();
        for (const site of destinations) {
          const option = element('label');
          option.style.cssText =
            'display:flex;align-items:center;gap:10px;min-height:44px;cursor:pointer';
          const radio = element('input');
          radio.type = 'radio';
          radio.name = radioGroup;
          radio.onchange = () => {
            if (radio.checked) selected = site;
            update();
          };
          option.append(radio, element('bdi', location(site)));
          choices.append(option);
        }
        input.oninput = update;
        update();
        const footer = element('div');
        footer.className = 'ext-footer';
        footer.append(cancel, accept);
        body.append(label, choices, footer);
      }
    );
  },
  create(request: Request, { name, destination }: Creation) {
    return review(
      request,
      I18n['com.affine.plugins.workspace-create'](),
      destination.cloud
        ? I18n['com.affine.plugins.workspace-create-cloud']()
        : I18n['com.affine.plugins.workspace-create-local'](),
      [
        { label: I18n['com.affine.plugins.workspace-name'](), value: name },
        {
          label: I18n['com.affine.plugins.workspace-destination'](),
          value: location(destination),
        },
      ]
    );
  },
  open(request: Request, current: Candidate, row: Candidate) {
    return review(
      request,
      I18n['com.affine.plugins.workspace-open'](),
      I18n['com.affine.plugins.workspace-open-detail'](),
      [
        {
          label: I18n['com.affine.plugins.workspace-current'](),
          value: description(current),
        },
        {
          label: I18n['com.affine.plugins.workspace-destination'](),
          value: description(row),
        },
      ]
    );
  },
};
