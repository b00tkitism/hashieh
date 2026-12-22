import { createElement } from 'react';

import type * as Registry from '../../core/src/commands/registry';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import { Glyph } from './glyph';
import type { Options } from './plugin';

// Plugin commands in AFFiNE's palette, and native commands for plugins. The
// registry loads after the host is constructed.
export function commandPalette(
  registry: () => typeof Registry | undefined,
  bridge: () => EditorBridge | undefined
) {
  return {
    palette: (command, run) => {
      if (
        registry()
          ?.AffineCommandRegistry.getAll()
          .some(existing => existing.id === command.id)
      ) {
        throw new PluginError('conflict', `Command collision: ${command.id}`);
      }
      return (
        registry()?.registerAffineCommand({
          id: command.id,
          label: command.title,
          icon: command.icon
            ? createElement(Glyph, { path: command.icon })
            : null,
          keyBinding:
            command.keybinding && command.editor
              ? { binding: command.keybinding, capture: true }
              : command.keybinding,
          run: () => {
            if (command.editor && command.keybinding) {
              bridge()?.syncShortcutSelection();
            }
            return run();
          },
        }) ?? (() => {})
      );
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
