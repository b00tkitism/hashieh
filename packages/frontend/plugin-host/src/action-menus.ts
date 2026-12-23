import type { EditorHost } from '@blocksuite/affine/std';
import { html, svg, type TemplateResult } from 'lit';
import { ifDefined } from 'lit/directives/if-defined.js';
import { join } from 'lit/directives/join.js';
import { keyed } from 'lit/directives/keyed.js';

import type { ActionItem, Choice } from './actions';

type Flags = { contains(flag: number): boolean; refresh(flag: number): void };
type Toolbar = {
  flags: Flags;
  placement$: { value: string };
};
type Run = (id: string, choice?: string) => void;
type SlashItem = {
  name: string;
  description?: string;
  icon: TemplateResult;
  group: string;
  searchAlias?: string[];
};

export const fallbackIcon = 'M5 5h14v14H5zM8 12h8m-4-4v8';
export const drawn = (path: string, size = 20) =>
  html`<svg
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    ${svg`<path d=${path}></path>`}
  </svg>`;
const icon = (path = fallbackIcon) => drawn(path);

const pressed = ({ active }: { active?: boolean }) =>
  ifDefined(active === undefined ? undefined : String(active));

/** The parts of a menu, in the order in which `forTargets` returned them. */
function groups(items: ActionItem[]) {
  const parts = new Map<string | undefined, ActionItem[]>();
  for (const item of items) {
    parts.set(item.group, [...(parts.get(item.group) ?? []), item]);
  }
  return [...parts.values()];
}

const testId = (id: string) => `extension-${id.replaceAll('.', '-')}`;

const separator = (orientation?: string) =>
  html`<editor-toolbar-separator
    data-orientation=${ifDefined(orientation)}
  ></editor-toolbar-separator>`;

/** An entry of a menu that opened from the toolbar. */
function menuEntry(
  item: { title: string; icon?: string } & Partial<Choice>,
  id: string,
  run: () => void,
  hasIcon = true
) {
  const { title, active, disabled } = item;
  const click = (event: MouseEvent) => {
    (event.currentTarget as HTMLElement)
      .closest<HTMLElement & { hide(): void }>('editor-menu-button')
      ?.hide();
    run();
  };
  return html`<editor-menu-action
    data-testid=${id}
    aria-label=${title}
    aria-pressed=${pressed(item)}
    aria-disabled=${ifDefined(disabled ? 'true' : undefined)}
    ?disabled=${disabled}
    @click=${click}
  >
    ${hasIcon ? icon(item.icon) : null}
    <span class="label" dir="auto" style="flex:1">${title}</span>
    ${active ? drawn('m5 12 5 5 9-10') : null}
  </editor-menu-action>`;
}

/** What the More menu of the toolbar shows. */
export function moreMenu(items: ActionItem[], run: Run) {
  return html`${join(
    groups(items).map(group =>
      group.map(item =>
        // A menu in a menu would close the first one.
        item.items
          ? item.items.map(choice =>
              menuEntry(
                {
                  ...choice,
                  title: `${item.title}: ${choice.title}`,
                  icon: choice.icon ?? item.icon,
                  disabled: item.disabled || choice.disabled,
                },
                `${testId(item.id)}-${choice.id}`,
                () => run(item.id, choice.id)
              )
            )
          : menuEntry(item, testId(item.id), () => run(item.id))
      )
    ),
    separator('horizontal')
  )}`;
}

export function toolbarButtons(
  items: ActionItem[],
  { placement$ }: Toolbar,
  run: Run
) {
  const inner = placement$.value === 'inner';
  const button = (item: ActionItem, id: string | undefined, more: boolean) =>
    html`<editor-icon-button
      data-testid=${ifDefined(id)}
      aria-label=${item.title}
      aria-pressed=${pressed(item)}
      aria-disabled=${ifDefined(item.disabled ? 'true' : undefined)}
      ?active=${!!item.active}
      ?disabled=${!!item.disabled}
      .tooltip=${item.title}
      .iconContainerPadding=${inner ? 4 : 2}
      .iconSize=${inner ? '16px' : undefined}
      @click=${more ? undefined : () => run(item.id)}
    >
      ${icon(item.icon)}${more ? drawn('m7 10 5 5 5-5', 12) : null}
    </editor-icon-button>`;
  const entry = (item: ActionItem) =>
    keyed(
      item.id + (item.items ? ':menu' : ''),
      item.items
        ? html`<editor-menu-button
            data-testid=${testId(item.id)}
            aria-label=${item.title}
            .contentPadding=${'8px'}
            .button=${button(item, undefined, true)}
          >
            <div data-size="small" data-orientation="vertical">
              ${item.items.map(choice =>
                menuEntry(
                  choice,
                  `${testId(item.id)}-${choice.id}`,
                  () => run(item.id, choice.id),
                  !!choice.icon
                )
              )}
            </div>
          </editor-menu-button>`
        : button(item, testId(item.id), false)
    );
  return html`${join(
    groups(items).map(group => group.map(entry)),
    inner ? null : separator()
  )}`;
}

// The slash menu gets the order in the same text.
const groupName = (name: string) => name.replaceAll(/[_@]/g, ' ');

/** Entries of the slash menu. It has no look for toggles or disabled ones. */
export function slashItems(items: ActionItem[], run: Run) {
  return items
    .filter(({ disabled }) => !disabled)
    .map((item, index): SlashItem & Record<string, unknown> => {
      const group = groupName(item.group ?? 'Notes');
      const searchAlias = [item.id.split('.').at(-1) ?? '', ...item.aliases];
      const shared = {
        name: item.title,
        description: item.description,
        icon: icon(item.icon),
        group: `8_${group}@${index}`,
        searchAlias,
      };
      return item.items
        ? {
            ...shared,
            subMenu: item.items
              .filter(({ disabled }) => !disabled)
              .map((choice, i): SlashItem & Record<string, unknown> => ({
                name: choice.title,
                icon: icon(choice.icon ?? item.icon),
                group: `0_${groupName(item.title)}@${i}`,
                // A search shows the choices in place of their command.
                searchAlias: [item.title, ...searchAlias],
                action: () => run(item.id, choice.id),
              })),
          }
        : { ...shared, action: () => run(item.id) };
    });
}

// The contexts of the toolbars that asked for plugin commands.
const toolbars = new WeakMap<EditorHost, Toolbar>();
export const rememberToolbar = (editor: EditorHost, toolbar: Toolbar) =>
  toolbars.set(editor, toolbar);

/** Draw an open toolbar again. Its reasons to be open are bits of a number. */
export function refreshToolbar(editor: EditorHost) {
  const flags = toolbars.get(editor)?.flags;
  const open = [1, 2, 4, 8, 16].find(flag => flags?.contains(flag));
  if (flags && open) {
    flags.refresh(open);
  }
}
