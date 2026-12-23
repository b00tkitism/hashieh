// Shortcuts of plugin commands, with the syntax of tinykeys, which AFFiNE's
// own commands use. Unlike those, a letter also works when the keyboard types
// another alphabet, and keys that produce text are left alone.
const modifiers = ['Shift', 'Meta', 'Alt', 'Control'];
const sequenceTimeout = 1000;

type Press = { held: string[]; key: string };

const platform = () =>
  typeof navigator === 'undefined' ? '' : navigator.platform;
const isApple = () => /Mac|iPod|iPhone|iPad/.test(platform());

const split = (keybinding: string): Press[] =>
  keybinding
    .trim()
    .split(/\s+/)
    .map(press => {
      const held = press.split(/\b\+/);
      return { key: held.pop() ?? '', held };
    });

const printable =
  /^(?:.|(?:Key|Digit|Bracket|Intl).+|Numpad(?:\d|Add|Comma|Decimal|Divide|Equal|Multiply|Subtract)|Backquote|Minus|Equal|Backslash|Semicolon|Quote|Comma|Period|Slash|Space)$/u;

/**
 * On Apple devices, Option with a character key types text. A shortcut that
 * would replace it also needs Command there, whatever its scope: the caret is
 * usually in a note.
 */
export function systemKeybinding(keybinding: string) {
  if (!isApple()) {
    return keybinding;
  }
  return split(keybinding)
    .map(({ held, key }) => {
      const typesText =
        held.includes('Alt') &&
        !held.some(name => ['$mod', 'Meta', 'Control'].includes(name)) &&
        printable.test(key);
      return [...(typesText ? ['$mod'] : []), ...held, key].join('+');
    })
    .join(' ');
}

function isHeld(event: KeyboardEvent, name: string) {
  // AltGr counts as other modifiers, depending on the system.
  const altGraph =
    platform() === 'Win32' ? ['Control', 'Alt'] : isApple() ? ['Alt'] : [];
  return (
    event.getModifierState(name) ||
    (altGraph.includes(name) && event.getModifierState('AltGraph'))
  );
}

function isKey(event: KeyboardEvent, key: string) {
  const { key: pressed, code, keyCode } = event;
  if (pressed.toUpperCase() === key.toUpperCase() || code === key) {
    return true;
  }
  // Option changes the character of any key, also to an ASCII one.
  const option = isApple() && event.altKey;
  if (/^\d$/.test(key)) {
    return (option || /^\P{ASCII}$/u.test(pressed)) && code === `Digit${key}`;
  }
  // A Latin layout has the letter on another key, so this one is not meant.
  if (
    !/^[a-z]$/i.test(key) ||
    (!option && /^(?:[ -~]|\p{Script=Latin})$/u.test(pressed))
  ) {
    return false;
  }
  // Browsers derive keyCode from the layout without Option, and from the
  // position if the layout has another alphabet.
  return keyCode
    ? String.fromCharCode(keyCode) === key.toUpperCase()
    : code === `Key${key.toUpperCase()}`;
}

function matches(event: KeyboardEvent, { held, key }: Press) {
  const names = held.map(name =>
    name === '$mod' ? (isApple() ? 'Meta' : 'Control') : name
  );
  return (
    isKey(event, key) &&
    names.every(name => isHeld(event, name)) &&
    modifiers.every(
      name => names.includes(name) || name === key || !isHeld(event, name)
    )
  );
}

/** The key belongs to an input method that is composing text. */
export const isComposing = (event: KeyboardEvent) =>
  event.isComposing || event.keyCode === 229;

export const isField = (target: unknown) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement;

// AltGr, or Option on Apple devices, with a key that gave a character.
function typesText(event: KeyboardEvent, { held }: Press) {
  if (
    held.includes('AltGraph') ||
    !(event.key === 'Dead' || /^[^a-z\d]$/iu.test(event.key))
  ) {
    return false;
  }
  const option = isApple() && event.altKey && !event.metaKey && !event.ctrlKey;
  const [target] = event.composedPath();
  return (
    (option || event.getModifierState('AltGraph')) &&
    (isField(target) ||
      (target instanceof HTMLElement && target.isContentEditable))
  );
}

/** Call `run` for each press, or for the last press of a sequence. */
export function bindKeys(
  keybinding: string,
  run: (event: KeyboardEvent) => void,
  capture: boolean
) {
  const presses = split(keybinding);
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    next = 0;
  };
  const pressed = (event: Event) => {
    // Browsers dispatch plain events as keydown when they fill in a form.
    if (!(event instanceof KeyboardEvent) || isComposing(event)) {
      return;
    }
    clearTimeout(timer);
    const press = presses[next];
    if (matches(event, press) && !typesText(event, press)) {
      next++;
      if (next === presses.length) {
        reset();
        run(event);
      }
    } else if (!event.getModifierState(event.key)) {
      reset();
    }
    if (next) {
      timer = setTimeout(reset, sequenceTimeout);
    }
  };
  window.addEventListener('keydown', pressed, { capture });
  return () => {
    clearTimeout(timer);
    window.removeEventListener('keydown', pressed, { capture });
  };
}
