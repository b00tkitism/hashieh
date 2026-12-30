import { createElement } from 'react';

import type * as Registry from '../../core/src/commands/registry';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import { Glyph } from './glyph';
import { bindKeys } from './keybindings';
import type { Options } from './plugin';
import { scopeOf } from './shortcuts';

// Plugin commands in AFFiNE's palette, and native commands for plugins. The
// registry loads after the host is constructed.
export function commandPalette(
  registry: () => typeof Registry | undefined,
  bridge: () => EditorBridge | undefined
) {
  const all = () => registry()?.AffineCommandRegistry.getAll() ?? [];
  return {
    palette: (command, run, shortcuts) => {
      const { id, icon, editor } = command;
      if (all().some(existing => existing.id === id)) {
        throw new PluginError('conflict', `Command collision: ${id}`);
      }
      shortcuts.app = () =>
        all().flatMap(command => {
          // Those of plugins ask here themselves.
          const keys = shortcuts.has(command.id)
            ? undefined
            : command.keyBinding;
          return keys
            ? [{ title: command.label.title, binding: keys.binding }]
            : [];
        });
      // Read each time: a translated title follows the language.
      let shown = command.title;
      const unregister = registry()?.registerAffineCommand({
        id,
        // The palette asks for this right after the condition below.
        label: () => shown,
        icon: icon ? createElement(Glyph, { path: icon }) : null,
        preconditionStrategy: () => {
          const target = editor && bridge();
          const offered = target && target.offer(id);
          shown = (offered && offered.label) || command.title;
          return !target || !!offered;
        },
        run: () => {
          const target = editor && bridge();
          return target ? target.launch(id, 'palette', run) : run();
        },
      });
      const registered = all().find(existing => existing.id === id);
      if (!unregister || !registered) {
        return () => {};
      }
      const active = () =>
        shortcuts.runs(command) ? shortcuts.of(command) : undefined;
      // Shown in the palette. The keys are bound below, by other rules.
      Object.defineProperty(registered, 'keyBinding', {
        get() {
          const binding = active();
          return binding && { binding, skipRegister: true };
        },
      });
      const pressed = (event: KeyboardEvent) => {
        // Commands of the app can have come since, with the same keys.
        if (!active()) {
          return;
        }
        const target = editor && bridge();
        if (!target) {
          event.preventDefault();
        }
        (target ? target.press(event, id, scopeOf(command), run) : run()).catch(
          console.error
        );
      };
      let unbind: (() => void) | undefined;
      const bind = () => {
        unbind?.();
        const binding = shortcuts.of(command);
        unbind = binding
          ? bindKeys(binding, pressed, scopeOf(command) === 'editor')
          : undefined;
      };
      bind();
      const off = shortcuts.changed.subscribe(bind);
      return () => {
        off();
        unbind?.();
        unregister();
      };
    },
    execute: id => {
      const command = registry()?.AffineCommandRegistry.get(id);
      if (!command) {
        throw new PluginError('not_found', `Unknown command: ${id}`);
      }
      return command.run();
    },
    nativeCommands: () =>
      all().map(({ id, label }) => ({ id, title: label.title })),
  } satisfies Pick<Options, 'palette' | 'execute' | 'nativeCommands'>;
}
