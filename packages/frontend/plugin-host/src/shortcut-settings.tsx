import { useI18n } from '@affine/i18n';
import {
  type KeyboardEvent,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';

import type { Host } from './host';
import { isApple, isComposing, shortcutLabel } from './keybindings';
import type { Entry } from './plugin';
import { isShortcut, type SystemBinding } from './shortcuts';
import { systemShortcutKey } from './system-shortcut-keys';

type Command = ReturnType<Host['commandsOf']>[number];

/**
 * The shortcut for keys that the user pressed. Letters are taken by what they
 * type, all other characters by the place of the key, which Shift and Option
 * do not change. Undefined for a modifier alone, `null` for keys that the app
 * needs.
 */
export function pressedShortcut(
  event: KeyboardEvent
): string | null | undefined {
  const { key, code, ctrlKey, metaKey, altKey, shiftKey } = event;
  if (['Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'Dead'].includes(key)) {
    return undefined;
  }
  const apple = isApple();
  const held = [
    (apple ? metaKey : ctrlKey) && '$mod',
    apple && ctrlKey && 'Control',
    !apple && metaKey && 'Meta',
    altKey && 'Alt',
    shiftKey && 'Shift',
  ].filter(name => typeof name === 'string');
  // Enter alone, for example, has to go on working in every form.
  if (!ctrlKey && !metaKey && !altKey && !/^F\d+$/.test(key)) {
    return null;
  }
  const name = /^[a-z]$/i.test(key)
    ? key.toUpperCase()
    : key.length > 1
      ? key
      : code;
  return name ? [...held, name].join('+') : null;
}

export function pressedSystemShortcut(event: KeyboardEvent) {
  const keys = pressedShortcut(event);
  return typeof keys === 'string' ? keys.replace(/\+Key([A-Z])$/, '+$1') : keys;
}

function DesktopShortcut({
  binding,
  title,
}: {
  binding: SystemBinding;
  title: string;
}) {
  const t = useI18n();
  const [recording, setRecording] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLButtonElement>(null);
  const name = t['com.affine.plugins.shortcut.global']() + ' · ' + title;
  useEffect(() => {
    if (recording) field.current?.focus();
  }, [recording]);
  const stop = () => {
    setRecording(false);
    requestAnimationFrame(() => change.current?.focus());
  };
  const record = (event: KeyboardEvent) => {
    if (isComposing(event.nativeEvent) || event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      stop();
      return;
    }
    const pressed = pressedSystemShortcut(event);
    if (pressed === undefined) return;
    if (!systemShortcutKey(pressed)) {
      setFailed(true);
      return;
    }
    setRecording(false);
    setFailed(false);
    binding
      .reassign(pressed)
      .then(result => {
        setFailed(result === 'conflict');
      })
      .catch(() => setFailed(true))
      .finally(stop)
      .catch(console.error);
  };
  return (
    <div className="ext-command">
      <span>
        <span dir="auto">{name}</span>
        {recording && (
          <small role="note">
            {t['com.affine.plugins.shortcut.global-hint']()}
          </small>
        )}
        {failed && (
          <small role="alert">
            {t['com.affine.plugins.shortcut.global-conflict']()}
          </small>
        )}
      </span>
      {recording ? (
        <button
          ref={field}
          className="ext-recording"
          data-shortcut-field
          onKeyDown={record}
          onBlur={() => setRecording(false)}
        >
          {t['com.affine.plugins.shortcut.press']()}
        </button>
      ) : (
        <>
          <kbd dir="ltr">{shortcutLabel(binding.keybinding)}</kbd>
          <span className="ext-shortcut">
            <button
              ref={change}
              aria-label={t['com.affine.plugins.shortcut.change-for']({ name })}
              onClick={() => {
                setFailed(false);
                setRecording(true);
              }}
            >
              {t['com.affine.plugins.shortcut.change']()}
            </button>
            <button
              aria-label={t['com.affine.plugins.shortcut.remove-for']({ name })}
              onClick={binding.dispose}
            >
              {t['com.affine.plugins.remove']()}
            </button>
          </span>
        </>
      )}
    </div>
  );
}

function CommandShortcut({
  runtime,
  command,
  editable,
}: {
  runtime: Host;
  command: Command;
  editable: boolean;
}) {
  const t = useI18n();
  const { shortcuts } = runtime;
  const { id, editor } = command;
  const title = editor?.title ?? command.title;
  const [recording, setRecording] = useState(false);
  const [refused, setRefused] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (recording) {
      field.current?.focus();
    }
  }, [recording]);
  const stop = (keybinding?: string | null) => {
    if (keybinding !== undefined) {
      shortcuts.choose(id, keybinding);
    }
    setRecording(false);
    setRefused(false);
    // The field that had the focus goes away.
    requestAnimationFrame(() => change.current?.focus());
  };
  const binding = shortcuts.of(command);
  const conflict = editable ? shortcuts.conflict(command) : undefined;
  const record = (event: KeyboardEvent) => {
    if (isComposing(event.nativeEvent) || event.key === 'Tab') {
      return;
    }
    // Neither the settings nor a command may answer to these keys.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      stop();
      return;
    }
    const pressed = pressedShortcut(event);
    setRefused(pressed === null);
    if (pressed) {
      stop(pressed);
    }
  };
  const problem =
    binding && !isShortcut(binding)
      ? t['com.affine.plugins.shortcut.invalid']()
      : conflict?.with === 'note'
        ? t['com.affine.plugins.shortcut.note']()
        : conflict &&
          t['com.affine.plugins.shortcut.conflict']({
            name: conflict.title ?? 'AFFiNE',
          });
  const system = shortcuts.system.get(id);
  return (
    <>
      <div className="ext-command">
        <span>
          <span dir="auto">{title}</span>
          {problem && !recording && <small role="note">{problem}</small>}
          {refused && (
            <small role="alert">
              {t['com.affine.plugins.shortcut.modifier']()}
            </small>
          )}
        </span>
        {recording ? (
          <button
            ref={field}
            className="ext-recording"
            data-shortcut-field
            onKeyDown={record}
            onBlur={() => {
              setRecording(false);
              setRefused(false);
            }}
          >
            {t['com.affine.plugins.shortcut.press']()}
          </button>
        ) : (
          <kbd>
            {binding
              ? shortcutLabel(binding)
              : editor?.surfaces.includes('slash')
                ? `/${editor.aliases?.[0] ?? id.split('.').at(-1)}`
                : ''}
          </kbd>
        )}
        {editable && !recording && (
          <span className="ext-shortcut">
            <button
              ref={change}
              aria-label={t['com.affine.plugins.shortcut.change-for']({
                name: title,
              })}
              onClick={() => setRecording(true)}
            >
              {t['com.affine.plugins.shortcut.change']()}
            </button>
            {binding && (
              <button
                aria-label={t['com.affine.plugins.shortcut.remove-for']({
                  name: title,
                })}
                onClick={() => stop(null)}
              >
                {t['com.affine.plugins.remove']()}
              </button>
            )}
            {shortcuts.isChosen(id) && (
              <button
                aria-label={t['com.affine.plugins.shortcut.reset-for']({
                  name: title,
                })}
                onClick={() => {
                  shortcuts.choose(id, undefined);
                  change.current?.focus();
                }}
              >
                {t['com.affine.plugins.shortcut.reset']()}
              </button>
            )}
          </span>
        )}
      </div>
      {editable && system && <DesktopShortcut binding={system} title={title} />}
    </>
  );
}

/** Only active OS-wide bindings belong in the access dialog. */
export function SystemShortcutPermissions({
  runtime,
  entry,
}: {
  runtime: Host;
  entry: Entry;
}) {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const { changed, system } = runtime.shortcuts;
  useEffect(() => changed.subscribe(refresh), [changed]);
  return runtime.commandsOf(entry).map(command => {
    const binding = system.get(command.id);
    return binding ? (
      <DesktopShortcut
        key={command.id}
        title={entry.manifest.name + ' · ' + command.title}
        binding={binding}
      />
    ) : null;
  });
}

/** The commands of a plugin in its details, with their shortcuts. */
export function CommandShortcuts({
  runtime,
  entry,
  editable,
}: {
  runtime: Host;
  entry: Entry;
  editable: boolean;
}) {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const { changed } = runtime.shortcuts;
  useEffect(() => changed.subscribe(refresh), [changed]);
  return runtime
    .commandsOf(entry)
    .map(command => (
      <CommandShortcut
        key={command.id}
        runtime={runtime}
        command={command}
        editable={editable}
      />
    ));
}
