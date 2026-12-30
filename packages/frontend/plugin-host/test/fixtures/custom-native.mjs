// Runs in the browser: the real host, editor bridge and editors, with a plugin
// that registers blocks and inline fields. See ../custom-page.mjs.
import './mounts-styles.mjs';

import { AffineSchemas } from '@blocksuite/affine/schemas';
import { duplicateSelectedModelsCommand } from '@blocksuite/affine/shared/commands';
import {
  DocModeExtension,
  EditorSettingExtension,
  GeneralSettingSchema,
  NotificationExtension,
  VirtualKeyboardProvider,
} from '@blocksuite/affine/shared/services';
import {
  BlockComponent,
  BlockSelection,
  BlockViewExtension,
  TextSelection,
} from '@blocksuite/affine/std';
import {
  BlockSchemaExtension,
  defineBlockSchema,
  Schema,
  Text,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import {
  MarkdownTransformer,
  ZipTransformer,
} from '@blocksuite/affine/widgets/linked-doc';
import { signal } from '@preact/signals-core';
import { html } from 'lit';
import { literal } from 'lit/static-html.js';
import * as Y from 'yjs';

import { TestAffineEditorContainer } from '../../../../../blocksuite/integration-test/src/editors';
import { effects } from '../../../../../blocksuite/integration-test/src/effects';
import { getTestStoreManager } from '../../../../../blocksuite/integration-test/src/store';
import { getTestViewManager } from '../../../../../blocksuite/integration-test/src/view';
import {
  TranscriptionBlockSchema,
  TranscriptionBlockSchemaExtension,
} from '../../../core/src/blocksuite/ai/blocks/transcription-block/model';
import { ActiveViews } from '../../src/active-views';
import { databaseExtensions } from '../../src/database-views';
import { EditorBridge } from '../../src/editor';
import {
  PluginStoreBridge,
  PluginViewBridge,
} from '../../src/editor-lifecycle';
import { Host } from '../../src/host';
import { markerStyle } from '../../src/marker-style';
import { modules } from '../../src/shared';
import { connect } from './command-targets-runtime.mjs';

const id = 'org.example.cards';
window.flavour = `${id}:card`;
window.log = [];
window.calls = [];
const commands = [
  ['flip', 'toolbar'],
  ['mark', 'more'],
].map(([name, surface]) => ({
  id: `cards.${name}`,
  title: name,
  editor: { surfaces: [surface], flavours: [flavour], write: true },
}));

const showCard = (el, props) => {
  const name = props.props.title;
  window.log.push(['mount', props.id]);
  el.innerHTML =
    '<div class="card" style="padding:12px;border:1px solid"><b></b> <input> <button>save</button></div>';
  const show = next => {
    window.shown[next.id] = next;
    el.querySelector('b').textContent = next.text;
  };
  show(props);
  el.querySelector('input').value = name;
  return {
    update: next => {
      window.log.push(['update', next.id]);
      show(next);
    },
    dispose: () => window.log.push(['dispose', props.id]),
  };
};
const showPlain = (el, props) => {
  window.log.push(['mount', props.id]);
  el.innerHTML = '<p class="plain" style="margin:0">plain</p>';
  return { dispose: () => window.log.push(['dispose', props.id]) };
};
const showFragile = (el, { props }) => {
  if (window.broken) {
    throw new Error('Broken mount');
  }
  el.innerHTML = `<p class="fragile">${props.title}</p>`;
  return { dispose() {} };
};
window.shown = {};
window.configure = api => {
  const defaults = { title: 'hello', count: 0 };
  for (const [name, mount] of Object.entries({
    card: showCard,
    plain: showPlain,
    fragile: showFragile,
  })) {
    api.registerBlock({
      flavour: `${id}:${name}`,
      version: 1,
      defaults,
      mount,
      ...window.extra?.[name],
    });
  }
  window.registerMore?.(api);
};

const saved = new Map();
const newHost = () =>
  new Host({
    version: '0.27.5',
    confirmChange: async change => change.kind === 'canvas-export',
    platform: 'web',
    modules,
    databases: async () => databaseExtensions,
    storage: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    },
    aiEdits: () => {},
    // A test answers instead of the user.
    aiReview: (_, preview, controls) => {
      window.review = { preview, controls };
      return { dispose() {} };
    },
  });
globalThis.__AFFINE_EXT__ = { modules };
effects();

const through = (Bridge, scope) => ({
  setup: di =>
    new Bridge().setup({
      scope,
      register: extensions =>
        [extensions].flat().forEach(extension => extension.setup(di)),
    }),
});

function newWorkspace(name) {
  const schema = new Schema();
  schema.register(AffineSchemas);
  const collection = new TestWorkspace({ id: name, schema });
  collection.storeExtensions = [
    ...getTestStoreManager().get('store'),
    TranscriptionBlockSchemaExtension,
    ...rawSchemas.map(BlockSchemaExtension),
    through(PluginStoreBridge, 'store'),
  ];
  collection.meta.initialize();
  return collection;
}

/** A block of a plugin that uses the editor itself. It fits only in a line. */
const badgeSchema = defineBlockSchema({
  flavour: 'ext.raw:badge',
  props: () => ({}),
  metadata: { version: 1, role: 'content', parent: ['affine:paragraph'] },
});
/** A block that is only for the items of the same plugin. */
const shelfSchema = defineBlockSchema({
  flavour: 'ext.raw:shelf',
  props: () => ({}),
  metadata: {
    version: 1,
    role: 'content',
    parent: ['affine:note'],
    children: ['ext.raw:item'],
  },
});
const itemSchema = defineBlockSchema({
  flavour: 'ext.raw:item',
  props: () => ({}),
  metadata: { version: 1, role: 'content', parent: ['ext.raw:shelf'] },
});
const rawSchemas = [badgeSchema, shelfSchema, itemSchema];
class RawBlock extends BlockComponent {
  renderBlock() {
    return html`<div contenteditable="false" style="padding:4px">
      ${this.model.flavour}${this.std.host.renderChildren(this.model)}
    </div>`;
  }
}
customElements.define('raw-block', RawBlock);
/** Without these, the user does not see the blocks of the other plugin. */
const rawViews = rawSchemas.map(({ model }) =>
  BlockViewExtension(model.flavour, literal`raw-block`)
);

/** Start the plugin, or a host without it, for the editors opened next. */
window.start = async (withPlugin = true, inlineAttributes = []) => {
  // The host before this one stands for a page that went well. Without files,
  // as in this WebKit, many that follow each other within seconds do not.
  saved.delete('starts');
  const host = newHost();
  const bridge = new EditorBridge(host);
  connect(host, bridge);
  host.binding.organisation = () => ({
    local: true,
    people: { me: () => undefined },
    access: { watchAccount: () => () => {} },
  });
  window.host = host;
  window.ctx = undefined;
  if (withPlugin) {
    await host.load([
      ...(window.extraViewers ?? []).map(
        ({ id, configure, capabilities = ['notes.read'] }) => ({
          installed: true,
          enabled: true,
          approval: 'sha256:fixture',
          assets: new Map(),
          base: 'https://example.test/plugins/',
          manifest: {
            id,
            version: '1.0.0',
            sdkVersion: '1.1.0',
            name: id,
            main: 'dist/renderer.js',
            tier: 'stable',
            platforms: ['web'],
            capabilities,
            activation: ['onStartup'],
          },
          load: async () => ({ configure, activate() {} }),
        })
      ),
      {
        installed: true,
        enabled: true,
        approval: 'sha256:fixture',
        assets: new Map(),
        base: 'https://example.test/plugins/',
        manifest: {
          id,
          version: '1.0.0',
          name: 'Cards',
          main: 'dist/renderer.js',
          tier: 'stable',
          platforms: ['web'],
          sdkVersion: '1.1.0',
          capabilities: [
            'workspace.write',
            'notes.read',
            'editor.observe',
            'canvas.export',
          ],
          activation: ['onStartup'],
          contributes: {
            commands,
            blockFlavours: [
              'card',
              'plain',
              'fragile',
              ...(window.moreFlavours ?? []),
            ].map(name => `${id}:${name}`),
            inlineAttributes,
          },
        },
        load: async () => ({
          configure: window.configure,
          activate: ctx => {
            window.ctx = ctx;
            for (const { id } of commands) {
              ctx.commands.register(id, at => {
                window.calls.push([id, at]);
              });
            }
          },
        }),
      },
    ]);
    await host.start();
    const entry = host.entries.get(id);
    window.entry = entry;
    if (entry?.status !== 'active') {
      throw new Error(
        `${entry?.status}: ${entry?.reason ?? host.errors.join()}`
      );
    }
  }
};

/** The app keeps the mode of each note. */
const modeOf = mode =>
  DocModeExtension({
    getEditorMode: () => mode,
    setEditorMode() {},
    getPrimaryMode: () => mode,
    setPrimaryMode() {},
    togglePrimaryMode: () => mode,
    onPrimaryModeChange: () => ({ unsubscribe() {} }),
  });
/** The keyboard of a phone, which the app supplies. */
const addKeyboard = di =>
  di.addImpl(VirtualKeyboardProvider, {
    visible$: signal(false),
    height$: signal(0),
    staticHeight$: signal(0),
    appTabSafeArea$: signal('0px'),
    show() {},
    hide() {},
  });
/** The messages of the app, and the title that it asks for a new note. */
window.toasts = [];
const notifications = NotificationExtension({
  toast: message => window.toasts.push(message),
  notify() {},
  confirm: async () => true,
  prompt: async ({ autofill }) => autofill ?? '',
});
let count = 0;
/** Open a note in an editor, new or with the content of another client. */
window.openNote = async ({
  update,
  mode = 'page',
  scope = mode,
  fill,
  isRawShown = false,
} = {}) => {
  const collection = newWorkspace(`notes-${++count}`);
  const store = collection.createDoc('note').getStore();
  store.load(() => {
    if (update) {
      Y.applyUpdate(store.spaceDoc, update);
      return;
    }
    const root = store.addBlock('affine:page', { title: new Text('Title') });
    store.addBlock('affine:surface', {}, root);
    window.note = store.addBlock('affine:note', {}, root);
    fill?.(store, window.note);
  });
  store.resetHistory();
  const workspace = {
    id: collection.id,
    rootYDoc: collection.doc,
    docCollection: {
      docs: collection.docs,
      meta: { getDocMeta: () => ({}) },
      slots: collection.slots,
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  const views = new ActiveViews(host.binding, () => {});
  views.show({
    provider: 'note',
    workspace,
    id: 'note',
    readonly: false,
    overlay: false,
  });
  const editor = new TestAffineEditorContainer();
  editor.doc = store;
  editor[`${mode}Specs`] = [
    ...getTestViewManager().get(scope),
    through(PluginViewBridge, scope),
    modeOf(mode),
    notifications,
    ...(isRawShown ? rawViews : []),
    EditorSettingExtension({
      setting$: signal(GeneralSettingSchema.parse({})),
    }),
    ...(scope.startsWith('mobile') ? [{ setup: addKeyboard }] : []),
  ];
  editor.mode = mode;
  const app = document.createElement('div');
  app.style.cssText =
    'width:min(900px, 100%);height:640px;overflow:auto;padding:60px 0';
  app.append(editor);
  document.body.replaceChildren(app);
  await editor.updateComplete;
  Object.assign(window, { store, editor, std: editor.std, collection });
  window.doc = await window.ctx?.docs.current();
};

const line = (store, parent, text) =>
  store.addBlock('affine:paragraph', { text: new Text(text) }, parent);
/** The lines `above` and `below`, with a card between them. */
window.openCard = async (options = {}) => {
  const { name = 'card', ...rest } = options;
  await start();
  await openNote({
    ...rest,
    fill: (store, note) => {
      window.above = line(store, note, 'above');
      window.below = line(store, note, 'below');
    },
  });
  doc.transact(() => {
    window.card = doc.insertCustomBlock(
      {
        flavour: `${id}:${name}`,
        text: 'Fallback',
        props: { title: 'hello', count: 0 },
      },
      above
    );
  });
  window.holder = doc.parent(card);
  store.resetHistory();
  await new Promise(resolve => setTimeout(resolve, 50));
};

/** The blocks below a block, as indented text lines without IDs. */
window.tree = (root = window.note, depth = 0) =>
  store
    .getModelById(root)
    .children.flatMap(model => [
      '  '.repeat(depth) +
        (model.flavour === 'affine:paragraph'
          ? ''
          : `${model.flavour.split(':')[1]}: `) +
        (model.yBlock.get('prop:text')?.toString() ?? ''),
      ...tree(model.id, depth + 1),
    ]);
window.selectedBlocks = () =>
  std.selection.value
    .filter(item => item.is(BlockSelection))
    .map(item => item.blockId);
window.selectBlock = (...ids) =>
  std.selection.setGroup(
    'note',
    ids.map(blockId => std.selection.create(BlockSelection, { blockId }))
  );

/** What an export of the open note downloads: `zip` or `markdown`. */
window.exportNote = async kind => {
  const { createObjectURL } = URL;
  const { click } = HTMLAnchorElement.prototype;
  let file;
  URL.createObjectURL = blob => {
    file = blob;
    return 'blob:export';
  };
  HTMLAnchorElement.prototype.click = () => {};
  try {
    await (kind === 'zip'
      ? ZipTransformer.exportDocs(collection, schemaOf(), [store])
      : MarkdownTransformer.exportDoc(store));
  } finally {
    URL.createObjectURL = createObjectURL;
    HTMLAnchorElement.prototype.click = click;
  }
  return file;
};
/** Import an archive and open its note. */
window.importNote = async archive => {
  const target = newWorkspace('import');
  const skipped = [];
  const [imported] = await ZipTransformer.importDocs(
    target,
    schemaOf(),
    archive,
    (...args) => skipped.push(args)
  );
  if (skipped.length) {
    throw new Error('Skipped ' + JSON.stringify(skipped));
  }
  await openNote({ update: Y.encodeStateAsUpdate(imported.spaceDoc) });
  window.note = store.getModelsByFlavour('affine:note')[0].id;
};
/** The schema that AFFiNE exports and imports with. */
const schemaOf = () =>
  new Schema().register([
    ...AffineSchemas,
    TranscriptionBlockSchema,
    ...rawSchemas,
    ...host.extensions.schemas.values(),
  ]);
window.stateOf = () => Y.encodeStateAsUpdate(store.spaceDoc);
// Not as window.Text, which is a class of the browser.
Object.assign(window, { Y, YText: Text, BlockSelection, TextSelection });
window.duplicate = duplicateSelectedModelsCommand;
const style = document.createElement('style');
style.textContent = markerStyle;
document.head.append(style);
window.ready = true;
