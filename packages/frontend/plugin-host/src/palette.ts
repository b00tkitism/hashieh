import { createElement } from 'react';

import type * as Registry from '../../core/src/commands/registry';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import { Glyph } from './glyph';
import { bindKeys, systemKeybinding } from './keybindings';
import type { Options } from './plugin';

// Plugin commands in AFFiNE's palette, and native commands for plugins. The
// registry loads after the host is constructed.
export function commandPalette(
  registry: () => typeof Registry | undefined,
  bridge: () => EditorBridge | undefined
) {
  return {
    palette: (command, run) => {
      const { id, title, icon, editor, keybinding } = command;
      if (
        registry()
          ?.AffineCommandRegistry.getAll()
          .some(existing => existing.id === id)
      ) {
        throw new PluginError('conflict', `Command collision: ${id}`);
      }
      const limited = editor?.write || editor?.flavours || editor?.selection;
      const scope = command.keybindingScope ?? (limited ? 'editor' : 'app');
      const binding = keybinding && systemKeybinding(keybinding);
      const unregister = registry()?.registerAffineCommand({
        id,
        label: title,
        icon: icon ? createElement(Glyph, { path: icon }) : null,
        // Shown in the palette. The keys are bound below, by other rules.
        keyBinding: binding ? { binding, skipRegister: true } : undefined,
        preconditionStrategy: () => !editor || bridge()?.offers(id) !== false,
        run: () => {
          const target = editor && bridge();
          return target ? target.launch(id, 'palette', run) : run();
        },
      });
      const pressed = (event: KeyboardEvent) => {
        const target = editor && bridge();
        if (!target) {
          event.preventDefault();
        }
        (target ? target.press(event, id, scope, run) : run()).catch(
          console.error
        );
      };
      const unbind =
        unregister && binding
          ? bindKeys(binding, pressed, scope === 'editor')
          : undefined;
      return () => {
        unbind?.();
        unregister?.();
      };
    },
    execute: id => {
      const command = registry()?.AffineCommandRegistry.get(id);
      if (!command) {
        throw new PluginError('not_found', `Unknown command: ${id}`);
      }
      return command.run();
    },
  } satisfies Pick<Options, 'palette' | 'execute'>;
}
