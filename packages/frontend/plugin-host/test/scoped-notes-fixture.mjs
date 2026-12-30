import { app } from './documents-fixture.mjs';
import { createHost, fixture } from './host-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const plugin = 'org.example.scoped-notes';
export const command = plugin + '.approve';
const capabilities = [
  'notes.scoped',
  'notes.read',
  'workspace.write',
  'storage',
  'notes.export',
  'links.read',
  'links.publish',
  'members.read',
  'grants.read',
  'grants.manage',
];
const manifest = {
  sdkVersion: '1.1.0',
  capabilities,
  requiredFeatures: ['scoped-notes'],
  contributes: { commands: [{ id: command, title: 'Choose notes' }] },
};

export async function setup(t, cloud = false, cross = false) {
  // Seed the app separately. The scoped extension never acquires the seeder's
  // broad context, event stream, services, Yjs documents or workspace handles.
  const files = new Map();
  const page = await setupWorkbench(
    t,
    cloud,
    ['notes.read', 'workspace.write', 'storage'],
    {
      ...(cross && {
        engine: {
          blob: {
            registerSource: async () => {},
            unregisterSource: async () => {},
            get: async id => files.get(id),
            set: async file => void files.set(file.key, file),
          },
        },
      }),
    }
  );
  const { ctx, ws, server, workspace } = page;
  const make = (title, text) =>
    ctx.docs.create(ws, {
      title,
      blocks: [{ flavour: 'affine:paragraph', text }],
    });
  const a = await make('Approved note', 'Approved line');
  const b = await make('Second note', 'دوم');
  const c = await make('Secret note', 'Hidden line');
  const first = (await ctx.docs.readBlocks(ws, a)).find(
    row => row.text === 'Approved line'
  ).id;
  await ctx.docs.edit(ws, a, doc => {
    doc.records(first).set('custom', 'private metadata');
  });
  const visible = new Set([a, b, c]);
  server.catalog = ({ only, after, limit }, audience) => {
    const ids = (only ?? [...visible])
      .filter(id => visible.has(id) && (!after || id > after))
      .sort();
    return {
      ...audience,
      ids: ids.slice(0, limit),
      hasMore: ids.length > limit,
    };
  };
  const reviews = [],
    changes = [],
    saved = [];
  const control = {
    chosen: [a, b],
    approve: () => true,
    confirm: () => false,
  };
  const host = createHost(
    {
      reviewNoteScope: {
        async select(question) {
          const choices = await question.load(undefined, question.signal);
          try {
            choices.validate?.();
            return choices.items.filter(item =>
              control.chosen.includes(item.id)
            );
          } finally {
            choices.dispose?.();
          }
        },
        async approve(question) {
          reviews.push(question);
          return control.approve(question);
        },
      },
      confirmChange: async question => {
        changes.push(question);
        return control.confirm(question);
      },
      nativeSave: async blob => {
        saved.push(blob);
        return { saved: true };
      },
    },
    app.Host
  );
  const binding = host.binding;
  binding.documents = app.documentServices();
  binding.organisation = app.organisationServices();
  binding.permission = async () => true;
  binding.docPermission = async () => () => true;
  const definition = cross
    ? {
        ...manifest,
        requiredFeatures: [
          ...manifest.requiredFeatures,
          'cross-workspace-notes',
        ],
        capabilities: [...capabilities, 'workspaces.cross', 'notes.import'],
      }
    : manifest;
  await host.load([fixture(plugin, definition, { activate: value => value })]);
  await host.start();
  binding.set(workspace, a);
  const scoped = await host.activate(plugin);
  const entry = host.entries.get(plugin);
  t.after(() => {
    binding.set();
    entry.lifetime.dispose();
  });
  const grant = (name, value) => host.grants.set(entry, [name], value);
  const ask = (scope = 'current', actions = ['read'], options = {}) =>
    scoped.scopedNotes.request({ scope, actions, ...options });
  return {
    ...page,
    a,
    b,
    c,
    first,
    visible,
    files,
    make,
    binding,
    host,
    entry,
    scoped,
    reviews,
    changes,
    saved,
    control,
    ask,
    grant,
  };
}
