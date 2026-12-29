// Shortcuts of plugin commands, with the syntax of tinykeys, which AFFiNE's
// own commands use. Unlike those, a letter also works when the keyboard types
// another alphabet, and keys that produce text are left alone.
const modifiers = ['Shift', 'Meta', 'Alt', 'Control'];
const sequenceTimeout = 1000;

type Press = { held: string[]; key: string };

const platform = () =>
  typeof navigator === 'undefined' ? '' : navigator.platform;
export const isApple = () => /Mac|iPod|iPhone|iPad/.test(platform());

export const split = (keybinding: string): Press[] =>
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

/** How settings show a shortcut, with the keys that work on this device. */
export function shortcutLabel(keybinding: string) {
  const names: Record<string, string> = isApple()
    ? { $mod: '⌘', Meta: '⌘', Alt: '⌥' }
    : { $mod: 'Ctrl', Control: 'Ctrl' };
  return split(systemKeybinding(keybinding))
    .map(({ held, key }) =>
      [
        ...held.map(name => names[name] ?? name),
        key.replace(/^(?:Key|Digit)(?=.$)/, ''),
      ].join('+')
    )
    .join(' ');
}

// Whether the keyboard types another alphabet than Latin, as far as its last
// letters tell. Such layouts have ASCII punctuation on some letter keys.
let otherAlphabet = false;

function learnAlphabet(event: KeyboardEvent) {
  const { key } = event;
  // Latin layouts have letters like "π" and "µ" too, mostly with Option or
  // AltGr.
  if (
    !/^(?!\p{Script=Common})\p{L}$/u.test(key) ||
    event.getModifierState('AltGraph') ||
    (isApple() && event.altKey)
  ) {
    return;
  }
  if (!/^\p{Script=Latin}$/u.test(key)) {
    otherAlphabet = true;
  } else if (!modifiers.some(name => event.getModifierState(name))) {
    // With a modifier, layouts for other alphabets can type Latin letters.
    otherAlphabet = false;
  }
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
    (!option &&
      (/^[\p{Script=Latin}\d ]$/u.test(pressed) ||
        (pressed === 'Dead' && !otherAlphabet)))
  ) {
    return false;
  }
  // Browsers derive keyCode from the layout without Option, and from the
  // position if the layout has another alphabet.
  const letter = key.toUpperCase();
  const named = String.fromCharCode(keyCode);
  if (/^[A-Z]$/.test(named)) {
    return named === letter;
  }
  // It can also name punctuation, which is at letters on Dvorak and AZERTY as
  // well as on Greek and Hebrew layouts.
  const maybeLatin = keyCode || (!option && /^[!-~]$/.test(pressed));
  return code === `Key${letter}` && (otherAlphabet || !maybeLatin);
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
    learnAlphabet(event);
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
