import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { resolve } from 'node:path';

import ts from 'typescript';

import { canvasFixture } from './canvas-fixture.mjs';
import { createHost, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';
import { uiFixture } from './ui-fixture.mjs';

// The SDK lives outside AFFiNE. Check its actual declaration files against
// activated contexts so adding a method to the SDK cannot silently omit it
// from the host. Behaviour is covered by the host and renderer suites.
const sdk = process.argv[2];
assert(sdk, 'Pass the root of the extensions repository');
const stable = resolve(sdk, 'packages/api/index.d.ts');
const internals = resolve(sdk, 'packages/internals/index.d.ts');
const program = ts.createProgram([stable, internals], {
  noResolve: true,
  noLib: true,
  types: [],
  strict: true,
});
const checker = program.getTypeChecker();

function declaration(file, name) {
  const source = program.getSourceFile(file);
  assert(source, `Missing ${file}`);
  const node = source.statements.find(
    statement => statement.name?.text === name
  );
  assert(node, `Missing SDK declaration ${name}`);
  return checker.getTypeAtLocation(node);
}

function checkMembers(value, type, path) {
  let count = 0;
  for (const member of checker.getPropertiesOfType(type)) {
    const key = member.getName();
    const label = `${path}.${key}`;
    assert(Object.hasOwn(value, key), `Missing ${label}`);
    if (label === 'ctx.node') {
      assert.equal(value[key], undefined);
      continue;
    }
    const memberType = checker.getNonNullableType(
      checker.getTypeOfSymbolAtLocation(member, member.valueDeclaration)
    );
    if (memberType.getCallSignatures().length) {
      assert.equal(typeof value[key], 'function', label);
      count++;
    } else if (
      memberType.flags &
      (ts.TypeFlags.Object | ts.TypeFlags.Intersection)
    ) {
      count += checkMembers(value[key], memberType, label);
    }
  }
  return count;
}

const runtime = createHost({ platform: 'desktop' });
const document = new Y.Doc();
const workspace = {
  id: 'notes',
  rootYDoc: new Y.Doc(),
  docCollection: {
    docs: new Map([['note', { loaded: true, spaceDoc: document }]]),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
  engine: { doc: { waitForDocLoaded: async () => {} } },
};
runtime.binding.set(workspace, 'note');
const nativeId = 'org.example.native';
let configureHost;
let stableHost;
const source = fixture(
  id,
  {
    platforms: ['desktop'],
    node: 'dist/node.js',
    capabilities: ['node', 'storage'],
  },
  {
    configure: host => {
      stableHost = host;
    },
    activate: context => context,
  }
);
await runtime.load([
  source,
  fixture(
    nativeId,
    {
      platforms: ['desktop'],
      tier: 'internals',
      engines: { affine: '~0.27.5' },
    },
    {
      configure(host) {
        configureHost = host;
      },
      activate: context => context,
    }
  ),
]);
await runtime.start();
const context = await runtime.activate(id);
assert.equal(context.node, undefined);
const handle = await context.docs.current();
const native = await runtime.activate(nativeId);
const handleType = declaration(stable, 'DocHandle');
const extensionMap = checker
  .getTypeOfPropertyOfType(handleType, 'ext')
  .getCallSignatures()[0]
  .getReturnType();
const canvas = await canvasFixture();
const platform = await uiFixture();
const counts = {
  LocalWriter: checkMembers(
    context.storage.local.writer('writer', () => undefined),
    declaration(stable, 'LocalWriter'),
    'local.writer()'
  ),
  Panel: checkMembers(
    platform.ui.openPanel('Contract', () => ({ dispose() {} })),
    declaration(stable, 'Panel'),
    'panel'
  ),
  StableConfigureHost: checkMembers(
    stableHost,
    declaration(stable, 'ConfigureHost'),
    'stable.configure'
  ),
  LocalCollection: checkMembers(
    await context.storage.local.open('contract'),
    declaration(stable, 'LocalCollection'),
    'local.open()'
  ),
  Canvas: checkMembers(
    await canvas.ctx.canvas.open(),
    declaration(stable, 'Canvas'),
    'canvas'
  ),
  PluginContext: checkMembers(
    context,
    declaration(stable, 'PluginContext'),
    'ctx'
  ),
  DocHandle: checkMembers(handle, handleType, 'doc'),
  BlockStorage: checkMembers(handle.ext('block'), extensionMap, 'doc.ext()'),
  ConfigureHost: checkMembers(
    configureHost,
    declaration(internals, 'ConfigureHost'),
    'configure'
  ),
};
canvas.dispose();
platform.dispose();
assert.equal(native.node, undefined);
for (const key of ['modules', 'framework', 'editor']) {
  assert.equal(key in context, false, `Stable context exposes ${key}`);
  assert(key in native, `Internals context missing ${key}`);
}
assert.throws(() => native.framework.configure(() => {}), /during configure/);
assert.throws(() => native.editor.registerSchema({}), /during configure/);
console.log(`SDK ${context.env.apiVersion} runtime methods:`, counts);
