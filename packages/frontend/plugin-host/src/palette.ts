import { createElement } from 'react';

import type * as Registry from '../../core/src/commands/registry';
import type { Source } from './actions';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import { Glyph } from './glyph';
import { bindKeys, editorKeybinding } from './keybindings';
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
      const launch = (source: Source) => {
        const target = editor && bridge();
        return target ? target.launch(id, source, run) : run();
      };
      const binding =
        keybinding && scope === 'editor'
          ? editorKeybinding(keybinding)
          : keybinding;
      const unregister = registry()?.registerAffineCommand({
        id,
        label: title,
        icon: icon ? createElement(Glyph, { path: icon }) : null,
        // Shown in the palette. The keys are bound below, by other rules.
        keyBinding: binding ? { binding, skipRegister: true } : undefined,
        preconditionStrategy: () => !editor || bridge()?.offers(id) !== false,
        run: () => launch('palette'),
      });
      const pressed = (event: KeyboardEvent) => {
        // Even a wider shortcut must not reach the note behind.
        if (!editor || bridge()?.acceptsKey(event, scope) !== false) {
          event.preventDefault();
          launch('shortcut').catch(console.error);
        }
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
