import { I18n } from '@affine/i18n';

import { stale } from './confirmed-change';
import { Lifetime } from './lifetime';
import {
  type NoteApproval,
  type NoteChoices,
  type NoteLabel,
  type NotePicker,
  type ScopeReview,
  tooMany,
} from './scoped-notes-model';
import { type DecisionField, ui } from './ui';
import {
  choiceButton as button,
  choicePanel as panel,
  choiceSearch as search,
} from './workspace-lifecycle-dialog';

const text = (name: string) => name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
const label = (row: NoteLabel) => text(row.label) || I18n.Untitled();

async function select(question: NotePicker) {
  const { scope, signal } = question;
  const multiple = scope === 'selected';
  let cleanup: (() => void) | undefined;
  const answer = await panel<NoteLabel[] | { error: unknown }>(
    question,
    I18n['com.affine.plugins.scope.choose'](),
    (body, done, cancel) => {
      body.dataset.noteSelection = scope;
      const help = document.createElement('p');
      help.textContent = multiple
        ? I18n['com.affine.plugins.scope.select-limit']()
        : I18n[`com.affine.plugins.scope.${scope}`]();
      const input = search(I18n['com.affine.plugins.scope.search']());
      input.type = 'search';
      const list = document.createElement('div');
      list.style.cssText =
        'display:grid;gap:6px;min-block-size:88px;overflow:auto;overscroll-behavior:contain';
      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      const actions = document.createElement('div');
      actions.className = 'ext-footer';
      actions.style.flexWrap = 'wrap';
      const pages: (string | undefined)[] = [];
      const selected = new Map<string, NoteLabel>();
      let at: string | undefined;
      let current: NoteChoices | undefined;
      let pending: AbortController | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const reset = () => {
        pending?.abort();
        pending = undefined;
        current?.dispose?.();
        current = undefined;
        clearTimeout(timeout);
      };
      const close = () => done({ error: stale() });
      const previous = button(
        I18n['com.affine.plugins.scope.previous'](),
        () => {
          if (pages.length) show(pages.pop());
        }
      );
      const next = button(I18n['com.affine.plugins.scope.next'](), () => {
        if (!current?.nextAfter) return;
        pages.push(at);
        show(current.nextAfter);
      });
      const accept = button(I18n['com.affine.plugins.scope.continue'](), () => {
        if (selected.size && current) done([...selected.values()]);
      });
      accept.dataset.reviewNotes = '';
      accept.disabled = true;
      const display = () => {
        if (!current) return;
        previous.disabled = pages.length === 0;
        next.disabled = !current.nextAfter;
        accept.disabled = !selected.size;
        status.textContent = current.items.length
          ? (pages.length + 1).toLocaleString() +
            (multiple ? ' · ' + selected.size.toLocaleString() + ' / 20' : '')
          : I18n['com.affine.plugins.scope.empty']();
        const items = current.items.map(row => {
          const item = button('', () => {
            if (!multiple) {
              done([row]);
              return;
            }
            if (selected.has(row.id)) selected.delete(row.id);
            else if (selected.size < 20) selected.set(row.id, row);
            display();
            const replacement = [...list.querySelectorAll('button')].find(
              el => el.dataset.scopeChoice === row.id
            );
            replacement?.focus({ preventScroll: true });
          });
          item.dataset.scopeChoice = row.id;
          item.style.cssText =
            'display:grid;gap:3px;white-space:normal;overflow-wrap:anywhere;min-height:48px;height:auto;text-align:start;padding:9px 12px';
          const chosen = selected.has(row.id);
          const title = document.createElement('bdi');
          title.textContent = (chosen ? '✓ ' : '') + label(row);
          const id = document.createElement('bdi');
          id.dir = 'ltr';
          id.textContent = row.id;
          item.append(title, id);
          if (multiple) {
            item.setAttribute('aria-pressed', String(chosen));
            item.disabled = !chosen && selected.size >= 20;
          }
          return item;
        });
        list.replaceChildren(...items);
      };
      const show = (from?: string) => {
        reset();
        const run = new AbortController();
        pending = run;
        const during = AbortSignal.any([signal, run.signal]);
        const query = input.value.toLocaleLowerCase().trim();
        list.replaceChildren();
        list.setAttribute('aria-busy', 'true');
        status.textContent = '…';
        previous.disabled = next.disabled = accept.disabled = true;
        const load = async () => {
          let cursor = from;
          for (let i = 0; i < 100; i++) {
            during.throwIfAborted();
            const choices = await question.load(cursor, during);
            if (during.aborted) {
              choices.dispose?.();
              return;
            }
            const rows = choices.items.filter(
              row =>
                !query ||
                label(row).toLocaleLowerCase().includes(query) ||
                row.id.toLocaleLowerCase().includes(query)
            );
            if (rows.length || !choices.nextAfter) {
              current = { ...choices, items: rows };
              if (choices.signal?.aborted) throw stale();
              choices.validate?.();
              choices.signal?.addEventListener('abort', close, {
                once: true,
                signal: during,
              });
              at = from;
              list.setAttribute('aria-busy', 'false');
              display();
              list.scrollTop = 0;
              return;
            }
            choices.dispose?.();
            cursor = choices.nextAfter;
          }
          throw tooMany();
        };
        load().catch(error => {
          if (!during.aborted) done({ error });
        });
      };
      input.oninput = () => {
        reset();
        list.replaceChildren();
        pages.length = 0;
        previous.disabled = next.disabled = accept.disabled = true;
        timeout = setTimeout(() => show(), 180);
      };
      actions.append(previous, next, cancel);
      if (multiple) actions.append(accept);
      const heading = document.createElement('bdi');
      heading.textContent =
        label(question.workspace) + ' · ' + question.workspace.id;
      body.append(heading, help, input, status, list, actions);
      cleanup = reset;
      show();
    }
  ).finally(() => cleanup?.());
  if (answer && 'error' in answer) throw answer.error;
  return answer;
}

async function approve(question: NoteApproval) {
  const {
    owner,
    workspace,
    account,
    actions,
    cross,
    signal,
    scope,
    notes,
    target,
    sample,
  } = question;
  const fields: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.plugin'](),
      value: text(owner.name),
      id: owner.id,
    },
    {
      label: cross
        ? I18n['com.affine.plugins.scope.source']()
        : I18n['com.affine.plugins.confirm.workspace'](),
      value: [label(workspace), cross?.sourceSite].filter(Boolean).join(' · '),
      id: workspace.id,
    },
    ...(cross
      ? [
          {
            label: I18n['com.affine.plugins.workspace-destination'](),
            value: [label(cross.destination), cross.destinationSite]
              .filter(Boolean)
              .join(' · '),
            id: cross.destination.id,
          },
        ]
      : []),
    ...(account
      ? [
          {
            label: I18n['com.affine.plugins.confirm.account'](),
            value: label(account),
            id: account.id,
          },
        ]
      : []),
    {
      label: I18n['com.affine.plugins.scope.actions'](),
      value: [
        ...actions.map(action => I18n[`com.affine.plugins.scope.${action}`]()),
        ...(cross?.copy ? [I18n['com.affine.plugins.scope.copy']()] : []),
      ].join('\n'),
    },
    {
      label: I18n[`com.affine.plugins.scope.${scope}`](),
      value: target
        ? label(target)
        : scope === 'workspace'
          ? I18n['com.affine.plugins.scope.whole']()
          : I18n['com.affine.plugins.scope.dynamic'](),
      ...(target && { id: target.id }),
    },
  ];
  if (target)
    fields.push({
      label: I18n['com.affine.plugins.scope.contents'](),
      value: [
        I18n['com.affine.plugins.scope.dynamic'](),
        ...(scope === 'folder'
          ? [I18n['com.affine.plugins.scope.folder-detail']()]
          : []),
        ...(sample ? [I18n['com.affine.plugins.scope.sample']()] : []),
      ].join('\n'),
    });
  for (const note of notes)
    fields.push({
      label: I18n['com.affine.plugins.confirm.doc'](),
      value: label(note),
      id: note.id,
    });
  const life = new Lifetime();
  try {
    return await ui(life, undefined, undefined, undefined, fields).confirm({
      title: I18n['com.affine.plugins.scope.review'](),
      message: I18n['com.affine.plugins.scope.effect'](),
      confirmLabel: I18n['com.affine.plugins.scope.allow'](),
      signal,
    });
  } finally {
    life.dispose();
  }
}
export const noteReview: ScopeReview = { select, approve };
