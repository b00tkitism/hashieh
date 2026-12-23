import { I18n } from '@affine/i18n';

import { errorText, PluginError } from './errors';
import type { Host } from './host';
import type { Lifetime } from './lifetime';
import type { Manifest } from './manifest';
import { type Entry, isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { isWritable } from './targets';
import { notify } from './ui';

type Command = Manifest['contributes']['commands'][number];
export type DocMenu = NonNullable<Command['menus']>[number];

/** The notes a menu was opened for. The command's handler gets it. */
export type DocsTarget = {
  menu: DocMenu;
  workspace: string;
  docIds: string[];
};

type Present = (target: DocsTarget) => string | false | undefined;

export type DocMenuItem = {
  id: string;
  title: string;
  icon?: string;
  disabled: boolean;
  run: () => void;
};

// Commands in AFFiNE's own menus for notes. They need no open editor, so none
// of the rules for blocks and selections in actions.ts apply.
export class DocMenus {
  private readonly presenters = new Map<string, Present>();

  constructor(private readonly host: Host) {}

  context({ commands }: Manifest['contributes'], lifetime: Lifetime) {
    return {
      presentMenu: (id: string, fn: Present) => {
        lifetime.assertActive();
        const command = commands.find(command => command.id === id);
        if (!command?.menus || this.presenters.has(id)) {
          throw new PluginError(
            'invalid',
            `Missing or duplicate menu command ${id}`
          );
        }
        this.presenters.set(id, fn);
        return lifetime.add(() => this.presenters.delete(id), 'presenter');
      },
    };
  }

  /** Several places can share one menu, which shows each command once. */
  list(menu: DocMenu | DocMenu[], docIds: string[]): DocMenuItem[] {
    const items = [menu].flat().flatMap(menu => this.listOne(menu, docIds));
    return items.filter(
      ({ id }, index) => items.findIndex(item => item.id === id) === index
    );
  }

  private listOne(menu: DocMenu, docIds: string[]): DocMenuItem[] {
    const { binding, entries } = this.host;
    const { workspace } = binding;
    if (
      !workspace ||
      !docIds.length ||
      docIds.some(
        id => !binding.hasDocument(id) || isDenied(binding, workspace, id)
      )
    ) {
      return [];
    }
    const target = () => ({
      menu,
      workspace: workspace.id,
      docIds: [...docIds],
    });
    return [...entries.values()]
      .filter(({ status }) => isEnabled(status))
      .flatMap(entry =>
        entry.manifest.contributes.commands.flatMap(
          (command): DocMenuItem[] => {
            const { id, icon, docs } = command;
            if (
              !command.menus?.includes(menu) ||
              (docIds.length > 1 && !docs?.multiple)
            ) {
              return [];
            }
            const label = this.label(entry, id, target());
            return label === false
              ? []
              : [
                  {
                    id,
                    icon,
                    title: label || command.title,
                    disabled: !this.allows(command, docIds),
                    run: () => this.run(entry, command, target()),
                  },
                ];
          }
        )
      );
  }

  private label({ lifetime }: Entry, id: string, target: DocsTarget) {
    try {
      const label = this.presenters.get(id)?.(target);
      if (label === undefined || label === false || typeof label === 'string') {
        return label;
      }
      throw new PluginError('invalid', 'Expected a synchronous menu label');
    } catch (error) {
      lifetime.report(`menu:${id}`, error);
      return false;
    }
  }

  private allows({ docs }: Command, docIds: string[]) {
    const { binding } = this.host;
    const { workspace } = binding;
    return (
      !docs?.write ||
      (!!workspace && docIds.every(id => isWritable(binding, workspace, id)))
    );
  }

  // The menu can stay open while the note is deleted or someone changes the
  // user's rights. The document handle checks each write again.
  private run({ manifest }: Entry, command: Command, target: DocsTarget) {
    const { binding } = this.host;
    if (
      binding.workspace?.id !== target.workspace ||
      target.docIds.some(id => !binding.hasDocument(id)) ||
      !this.allows(command, target.docIds)
    ) {
      notify(I18n['com.affine.plugins.action-unavailable']());
      return;
    }
    this.host.execute(command.id, target).catch(error => {
      notify(`${manifest.name}: ${errorText(error)}`);
    });
  }
}
