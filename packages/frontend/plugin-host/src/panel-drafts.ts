import { I18n } from '@affine/i18n';

/** One record for all panels of a plugin, on this device and for one account. */
export type DraftStore = { get(): string | null; set(drafts: string): void };
type Values = Record<string, string>;
/** `from` is what the changed fields had when the user began. */
type Draft = { at: number; values: Values; from: Values };
type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const maxDrafts = 30;
/** Together, in characters. Browsers give the whole app a few million. */
const maxLength = 500_000;
const notKept = new Set([
  'password',
  'search',
  'file',
  'hidden',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
]);

const lengthOf = ({ values, from }: Draft) =>
  Object.values({ ...values }).join('').length +
  Object.values({ ...from }).join('').length;

function read(store: DraftStore): Record<string, Draft> {
  try {
    const saved: unknown = JSON.parse(store.get() ?? '{}');
    return saved && typeof saved === 'object'
      ? (saved as Record<string, Draft>)
      : {};
  } catch {
    return {};
  }
}

/** Fails if the draft does not fit, so that the user can be asked instead. */
function write(store: DraftStore, key: string, draft?: Draft) {
  const { [key]: previous, ...others } = read(store);
  if (!draft && !previous) {
    return;
  }
  const kept = Object.entries(others).toSorted(([, a], [, b]) => b.at - a.at);
  let length = 0;
  // The oldest go first when there are too many.
  const fits = [...(draft ? [[key, draft] as const] : []), ...kept]
    .slice(0, maxDrafts)
    .filter(([, item]) => (length += lengthOf(item)) <= maxLength);
  if (draft && fits[0]?.[0] !== key) {
    throw new Error('The draft is too long');
  }
  store.set(JSON.stringify(Object.fromEntries(fits)));
}

/** The fields that people write in, by names that are the same next time. */
function fieldsOf(body: HTMLElement) {
  const fields = new Map<string, Field>();
  for (const field of body.querySelectorAll<Field>('input,textarea,select')) {
    if (notKept.has(field.type) || ('readOnly' in field && field.readOnly)) {
      continue;
    }
    const name = field.name || field.getAttribute('aria-label') || field.type;
    let unique = name;
    for (let i = 2; fields.has(unique); i++) {
      unique = `${name} ${i}`;
    }
    fields.set(unique, field);
  }
  return fields;
}

function fill(field: Field, value: string) {
  // React replaces the setter of the element, and would then see no change.
  const { set } =
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value') ??
    {};
  if (set) {
    set.call(field, value);
  } else {
    field.value = value;
  }
  // The plugin checks what is typed, and enables its buttons, by this.
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Keep what people type in a panel until the plugin closes it, and put it back
 * when a panel with this key opens again. `ask` holds the page while the
 * device refuses to keep it.
 */
export function keepDraft(
  store: DraftStore,
  key: string,
  body: HTMLElement,
  ask: () => () => void
) {
  // By name, because a panel can replace a field when it draws again.
  const initial = new Map<string, string>();
  // Fields that the panel does not have yet keep their part of the draft.
  const waiting = new Map<string, { value: string; from?: string }>();
  const saved = read(store)[key];
  for (const [name, value] of Object.entries(saved?.values ?? {})) {
    waiting.set(name, { value, from: saved.from?.[name] });
  }
  const restored = new Set<string>();
  let note: HTMLElement | undefined;
  let release: (() => void) | undefined;
  let ended = false;

  const save = () => {
    if (ended) {
      return;
    }
    const values: Values = {};
    const from: Values = {};
    for (const [name, { value, from: before = '' }] of waiting) {
      values[name] = value;
      from[name] = before;
    }
    for (const [name, field] of fieldsOf(body)) {
      const before = initial.get(name) ?? '';
      if (field.value !== before) {
        values[name] = field.value;
        from[name] = before;
      }
    }
    const hasDraft = Object.keys(values).length > 0;
    try {
      write(
        store,
        key,
        hasDraft ? { at: Date.now(), values, from } : undefined
      );
      release?.();
      release = undefined;
    } catch (error) {
      console.warn('The draft of a panel was not kept', error);
      if (hasDraft) {
        release ??= ask();
      }
    }
  };

  const tell = (changed: boolean) => {
    note?.remove();
    note = document.createElement('div');
    note.className = 'ext-draft';
    const text = document.createElement('span');
    text.setAttribute('role', 'status');
    text.textContent = changed
      ? I18n['com.affine.plugins.draft.changed']()
      : I18n['com.affine.plugins.draft.restored']();
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.className = 'ext-button';
    discard.textContent = I18n['com.affine.plugins.draft.discard']();
    discard.onclick = () => {
      waiting.clear();
      note?.remove();
      const fields = [...fieldsOf(body)].filter(([name]) => restored.has(name));
      for (const [name, field] of fields) {
        fill(field, initial.get(name) ?? '');
      }
      save();
      fields.find(([, field]) => !field.disabled)?.[1].focus();
    };
    note.append(text, discard);
    body.prepend(note);
  };

  let changed = false;
  const learn = () => {
    const back: [Field, string][] = [];
    for (const [name, field] of fieldsOf(body)) {
      if (initial.has(name)) {
        continue;
      }
      initial.set(name, field.value);
      const draft = waiting.get(name);
      waiting.delete(name);
      if (draft && draft.value !== field.value) {
        changed ||= draft.from !== undefined && draft.from !== field.value;
        restored.add(name);
        back.push([field, draft.value]);
      }
    }
    for (const [field, value] of back) {
      fill(field, value);
    }
    if (back.length) {
      tell(changed);
    }
  };
  learn();
  body.addEventListener('input', save, { capture: true });
  // Some panels draw their fields later, or draw more of them.
  const observer = new MutationObserver(learn);
  observer.observe(body, { childList: true, subtree: true });

  const stop = () => {
    ended = true;
    observer.disconnect();
    release?.();
    release = undefined;
  };
  return {
    /** What was typed is saved elsewhere, or given up. */
    end() {
      stop();
      try {
        write(store, key);
      } catch (error) {
        console.warn('The draft of a panel was not removed', error);
      }
    },
    dispose: stop,
  };
}
