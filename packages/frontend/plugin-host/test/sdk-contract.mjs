import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dirname, resolve } from 'node:path';

import ts from 'typescript';

import { canvasFixture } from './canvas-fixture.mjs';
import { createHost, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';
import { checkManifests } from './sdk-manifest.mjs';
import { uiFixture } from './ui-fixture.mjs';

// The SDK lives outside AFFiNE. Check its actual declaration files against
// activated contexts so adding a method to the SDK cannot silently omit it
// from the host. Behaviour is covered by the host and renderer suites.
const sdk = process.argv[2];
assert(sdk, 'Pass the root of the extensions repository');
const stable = resolve(sdk, 'packages/api/index.d.ts');
const internals = resolve(sdk, 'packages/internals/index.d.ts');
const options = { noLib: true, types: [], strict: true };
const compiler = ts.createCompilerHost(options);
// Follow the SDK's own domain files. Upstream and library types are not
// needed to list its members, and take minutes to load.
compiler.resolveModuleNameLiterals = (names, file) =>
  names.map(({ text }) => {
    let resolvedFileName;
    if (text === '@affine-ext/api') {
      resolvedFileName = stable;
    } else if (/^\.\/(?!generated)/.test(text)) {
      resolvedFileName =
        resolve(dirname(file), text.replace(/(?:\.js)?$/, '')) + '.d.ts';
    }
    return {
      resolvedModule: resolvedFileName && {
        resolvedFileName,
        extension: ts.Extension.Dts,
      },
    };
  });
const program = ts.createProgram([stable, internals], options, compiler);
const checker = program.getTypeChecker();

// Members can match by name and still differ in arguments or results. Compile
// the host's inferred types against the same declarations.
{
  const root = resolve(import.meta.dirname, '..');
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(resolve(root, 'tsconfig.host.json'), ts.sys.readFile)
      .config,
    ts.sys,
    root
  );
  const types = resolve(root, 'test/sdk-types.ts');
  const signatures = ts.createProgram({
    rootNames: [types, ...config.fileNames.filter(f => f.endsWith('.d.ts'))],
    options: {
      ...config.options,
      paths: {
        ...config.options.paths,
        '@affine-ext/api': [stable],
        '@affine-ext/internals/services': [
          resolve(sdk, 'packages/internals/services.d.ts'),
        ],
        // The SDK has generated declarations of its own.
        '@toeverything/infra': [resolve(root, '../../common/infra/src')],
      },
    },
    projectReferences: config.projectReferences,
  });
  const source = signatures.getSourceFile(types);
  const problems = [
    ...signatures.getOptionsDiagnostics(),
    ...signatures.getSyntacticDiagnostics(source),
    ...signatures.getSemanticDiagnostics(source),
  ];
  assert.equal(
    problems.length,
    0,
    '\n' +
      ts.formatDiagnostics(problems, {
        getCurrentDirectory: () => root,
        getCanonicalFileName: file => file,
        getNewLine: () => '\n',
      })
  );
  assert.deepEqual(untyped(signatures, source, root), [
    // The caller chooses the result type of a service.
    'context.plugins.call()<Promise>',
    // TypeScript's own default for what an iterator returns when it ends.
    'context.ai.chat()<AsyncIterableIterator>',
    'context.ai.stream()<AsyncIterableIterator>',
  ]);
  // Prove that the walk finds one wherever a type can hold it.
  assert.deepEqual(untyped(signatures, source, root, 'loose'), [
    'value.plain',
    'value.promise<Promise>',
    'value.record[]',
    'value.nested.usage',
    'value.picked.id',
    'value.optional.id',
    'value.settled<PromiseFulfilledResult>',
    'value.result()<Promise><Map>',
  ]);
}

// An inferred 'any' satisfies every published type, so the comparison above
// cannot see it. List the members where the host has one.
function untyped(program, source, root, name = 'contract') {
  const checker = program.getTypeChecker();
  const seen = new Set();
  const found = new Set();
  const typeOf = symbol => checker.getTypeOfSymbolAtLocation(symbol, source);
  function visit(type, path) {
    if (type.flags & ts.TypeFlags.Any) {
      found.add(path);
    }
    // A named union from a library, such as Transferable, is not the host's to
    // declare either. Any arguments it takes would be.
    const alias = type.aliasSymbol?.declarations?.[0].getSourceFile().fileName;
    if (alias && !alias.startsWith(root + '/') && !type.aliasTypeArguments) {
      return;
    }
    if (type.isUnionOrIntersection()) {
      if (!seen.has(type)) {
        seen.add(type);
        type.types.forEach(item => visit(item, path));
      }
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object)) {
      return;
    }
    // Library and upstream types are not the host's to declare, but their
    // arguments are, as in Promise<any>. A mapped type such as Record has no
    // arguments to list; its members are the host's.
    const file = type.symbol?.declarations?.[0].getSourceFile().fileName;
    const mapped = type.objectFlags & ts.ObjectFlags.Mapped;
    if (file && !file.startsWith(root + '/') && !mapped) {
      for (const argument of checker.getTypeArguments(type)) {
        visit(argument, `${path}<${type.symbol.name}>`);
      }
      return;
    }
    if (seen.has(type)) {
      return;
    }
    seen.add(type);
    for (const item of checker.getTypeArguments(type)) {
      visit(item, `${path}<>`);
    }
    for (const { type: item } of checker.getIndexInfosOfType(type)) {
      visit(item, `${path}[]`);
    }
    for (const signature of type.getCallSignatures()) {
      visit(signature.getReturnType(), `${path}()`);
      for (const parameter of signature.getParameters()) {
        visit(typeOf(parameter), `${path}(${parameter.name})`);
      }
    }
    for (const member of checker.getPropertiesOfType(type)) {
      visit(typeOf(member), `${path}.${member.name}`);
    }
  }
  const contract = source.statements.find(
    node => ts.isFunctionDeclaration(node) && node.name.text === name
  );
  for (const parameter of contract.parameters) {
    visit(checker.getTypeAtLocation(parameter), parameter.name.getText());
  }
  return [...found];
}

function declaration(file, name) {
  const source = program.getSourceFile(file);
  assert(source, `Missing ${file}`);
  const symbol = checker
    .getExportsOfModule(checker.getSymbolAtLocation(source))
    .find(item => item.getName() === name);
  assert(symbol, `Missing SDK declaration ${name}`);
  return checker.getDeclaredTypeOfSymbol(
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol
  );
}

const slotProps = declaration(stable, 'SlotProps');
const checked = await checkManifests(
  sdk,
  new Map(
    checker
      .getPropertiesOfType(slotProps)
      .map(slot => [
        slot.getName(),
        checker
          .getPropertiesOfType(checker.getTypeOfSymbol(slot))
          .map(prop => prop.getName()),
      ])
  )
);

function checkMembers(value, type, path) {
  let count = 0;
  for (const member of checker.getPropertiesOfType(type)) {
    const key = member.getName();
    const label = `${path}.${key}`;
    assert(Object.hasOwn(value, key), `Missing ${label}`);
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

// The class objects need the whole app. sdk-types.ts compares their members and
// core-services.test.mjs resolves them.
const [services, scopes] = ['CoreServices', 'CoreScopes'].map(table => {
  const members = checker
    .getPropertiesOfType(declaration(internals, table))
    .map(member => [member.getName(), {}]);
  assert(members.length > 0);
  return Object.fromEntries(members);
});
const runtime = createHost({ platform: 'desktop', services, scopes });
const document = new Y.Doc();
const workspace = {
  id: 'notes',
  rootYDoc: new Y.Doc(),
  docCollection: {
    meta: { name: 'Notes', getDocMeta: () => undefined },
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
    capabilities: ['storage'],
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
assert(!('node' in context));
const handle = await context.docs.current();
const native = await runtime.activate(nativeId);
const handleType = declaration(stable, 'DocHandle');
const extensionMap = checker
  .getTypeOfPropertyOfType(handleType, 'records')
  .getCallSignatures()[0]
  .getReturnType();
const canvas = await canvasFixture();
const platform = await uiFixture();
const state = {};
const awareness = Object.assign(new EventEmitter(), {
  clientID: 1,
  getStates: () => new Map([[1, state]]),
  getLocalState: () => state,
  setLocalStateField: (key, value) => {
    state[key] = value;
  },
});
canvas.store.awarenessStore = { awareness };
canvas.blocks.set('board', new Y.Map());
const session = canvas.doc.presence.join('board', () => {});
assert.equal(session.active, true);
const sessionType = checker
  .getTypeOfPropertyOfType(
    checker.getTypeOfPropertyOfType(handleType, 'presence'),
    'join'
  )
  .getCallSignatures()[0]
  .getReturnType();
const counts = {
  PresenceSession: checkMembers(session, sessionType, 'doc.presence.join()'),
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
  BlockStorage: checkMembers(
    handle.records('block'),
    extensionMap,
    'doc.records()'
  ),
  ConfigureHost: checkMembers(
    configureHost,
    declaration(internals, 'ConfigureHost'),
    'configure'
  ),
};
canvas.dispose();
assert.equal(session.active, false);
assert.equal(awareness.listenerCount('change'), 0);
platform.dispose();
assert(!('node' in native));
for (const key of ['modules', 'services', 'framework']) {
  assert.equal(key in context, false, `Stable context exposes ${key}`);
  assert(key in native, `Internals context missing ${key}`);
}
// Both tiers have `editor`. Only internals can extend the editor itself.
for (const key of [
  'registerSchema',
  'registerView',
  'registerStore',
  'onDidCreate',
]) {
  assert.equal(key in context.editor, false, `Stable editor exposes ${key}`);
  assert(key in native.editor, `Internals editor missing ${key}`);
}
assert(Object.keys(context.editor).every(key => key in native.editor));
assert.throws(() => native.framework.configure(() => {}), /during configure/);
assert.throws(() => native.editor.registerSchema({}), /during configure/);
console.log(`SDK ${context.env.sdkVersion} runtime methods:`, counts);
console.log('Same in the host, CLI and SDK:', checked);
