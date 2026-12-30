import type { Item } from 'yjs';

import {
  type IconData,
  IconType,
} from '../../component/src/ui/icon-picker/type';
import { WorkspaceDBService } from '../../core/src/modules/db';
import { DocPropertiesStore } from '../../core/src/modules/doc/stores/doc-properties';
import { ExplorerIconService } from '../../core/src/modules/explorer-icon/services/explorer-icon';
import type { Workspace } from '../../core/src/modules/workspace';

let emojis: Set<string> | undefined;
async function choices() {
  const { icons, iconColors } =
    await import('../../component/src/ui/icon-picker/picker/affine-icon/choices');
  type Color = keyof typeof iconColors;
  const colors = Object.keys(iconColors) as Color[];
  const names = icons.map(icon => icon.name);
  return {
    names,
    colors,
    color: (color: Color) => iconColors[color],
    name: (color: string) => colors.find(key => iconColors[key] === color),
  };
}
async function emojiSet() {
  if (!emojis) {
    type Emoji = { unicode: string; skins?: { unicode: string }[] };
    const groups: { emojis: Emoji[] }[] = (
      await import('../../component/src/ui/icon-picker/picker/emoji/data/en.json')
    ).default;
    emojis = new Set(
      groups.flatMap(group =>
        group.emojis.flatMap(e => [
          e.unicode,
          ...(e.skins ?? []).map(s => s.unicode),
        ])
      )
    );
  }
  return emojis;
}

export type NativeAppearancePatch = {
  pageWidth?: 'fullWidth' | 'standard' | null;
  whiteboardTheme?: 'system' | 'light' | 'dark';
  icon?:
    | null
    | { type: 'emoji'; unicode: string }
    | { type: 'affine-icon'; name: string; color: string };
};

export function coreNoteAppearance(workspace: Workspace) {
  const database = () => workspace.scope.get(WorkspaceDBService);
  const props = () => workspace.scope.get(DocPropertiesStore);
  const explorer = () => workspace.scope.get(ExplorerIconService);
  const iconTable = () => database().db.explorerIcon.props.storageDocId;
  // A note keeps its revision until one of these three registers changes.
  // Never rely on a date or on the visible values alone for an ABA edit.
  const revisions = new WeakMap<
    object,
    {
      items: (Item | undefined)[];
      page: unknown;
      theme: unknown;
      version: string;
    }
  >();
  return {
    iconTable,
    choices,
    emojiSet,
    current(id: string, scope: string) {
      const note = workspace.docCollection.docs.get(id);
      if (!note) return;
      const db = database();
      const propMap = db.tableDocs
        .get(db.db.docProperties.props.storageDocId)
        ?.share.get(id);
      const iconMap = db.tableDocs.get(iconTable())?.share.get('doc:' + id);
      const items = [
        // Deleting an icon tombstones its existing Y.Item in place.
        iconMap?._map.get('icon'),
        iconMap?._map.get('$$DELETED'),
        propMap?._map.get('pageWidth'),
        propMap?._map.get('edgelessColorTheme'),
      ].map(item => (item?.deleted ? undefined : item));
      const { pageWidth: page, edgelessColorTheme: theme } =
        props().getDocProperties(id);
      const icon = explorer().getIcon('doc', id)?.icon;
      let state = revisions.get(note);
      if (
        !state ||
        items.some((item, index) => item !== state?.items[index]) ||
        state.page !== page ||
        state.theme !== theme
      ) {
        state = { items, page, theme, version: crypto.randomUUID() };
        revisions.set(note, state);
      }
      return {
        id,
        version: scope + state.version,
        pageWidth: page ?? null,
        whiteboardTheme: theme ?? 'system',
        icon: icon ?? null,
      };
    },
    write(id: string, patch: NativeAppearancePatch) {
      const previous = props().getDocProperties(id);
      const note = workspace.docCollection.docs.get(id);
      if (!note) throw new Error('Missing document');
      const display =
        patch.pageWidth !== undefined || patch.whiteboardTheme !== undefined;
      if (display) {
        props().updateDocProperties(id, {
          ...(patch.pageWidth === undefined
            ? {}
            : { pageWidth: patch.pageWidth }),
          ...(patch.whiteboardTheme === undefined
            ? {}
            : { edgelessColorTheme: patch.whiteboardTheme }),
        });
      }
      if (patch.icon !== undefined) {
        const icon: IconData | undefined =
          patch.icon === null
            ? undefined
            : patch.icon.type === 'emoji'
              ? { type: IconType.Emoji, unicode: patch.icon.unicode }
              : {
                  type: IconType.AffineIcon,
                  name: patch.icon.name,
                  color: patch.icon.color,
                };
        try {
          explorer().setIcon({ where: 'doc', id, icon });
        } catch (error) {
          // The two native tables have distinct transactions. Undo only
          // this call's display updates if the icon operation failed.
          if (display && workspace.docCollection.docs.get(id) === note) {
            const current = props().getDocProperties(id);
            const restoreWidth =
              patch.pageWidth !== undefined &&
              (current.pageWidth ?? null) === patch.pageWidth;
            const restoreTheme =
              patch.whiteboardTheme !== undefined &&
              current.edgelessColorTheme === patch.whiteboardTheme;
            if (restoreWidth || restoreTheme)
              props().updateDocProperties(id, {
                ...(restoreWidth
                  ? { pageWidth: previous.pageWidth ?? null }
                  : {}),
                ...(restoreTheme
                  ? { edgelessColorTheme: previous.edgelessColorTheme ?? null }
                  : {}),
              });
          }
          throw error;
        }
      }
    },
  };
}
