// Compare the checked-out host and SDK directly. No workspace report is
// required, and no application, plugin, database or browser is started.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, resolve, sep } from 'node:path';

import { mutations } from './conformance-mutations.mjs';

const [sdk, flag, ...rest] = process.argv.slice(2);
assert(
  sdk && !rest.length && [undefined, '--mutations', '--json'].includes(flag),
  'Usage: node tools/extensions/conformance.mjs SDK [--mutations|--json]'
);
const fork = resolve(import.meta.dirname, '../..');
const roots = {
  fork,
  sdk: resolve(sdk),
  host: resolve(fork, 'packages/frontend/plugin-host'),
};
const require = createRequire(resolve(roots.host, 'package.json'));
const ts = require('typescript');
const { build } = require('esbuild');
const Ajv = require('ajv');
const matrix = JSON.parse(
  readFileSync(new URL('./conformance.json', import.meta.url), 'utf8')
);

function pathFor(key) {
  const [scope, ...parts] = key.split('/');
  const path = resolve(roots[scope], ...parts);
  assert(path.startsWith(roots[scope] + sep), key);
  return path;
}
const sources = new Map();
function read(key) {
  if (!sources.has(key)) sources.set(key, readFileSync(pathFor(key), 'utf8'));
  return sources.get(key);
}

// The negative checks only replace entry points. Dependencies resolve from
// the same checkout as the unmodified host and CLI.
const modules = new Map();
async function load(key, source) {
  const contents = source(key);
  if (!modules.has(contents)) {
    const path = pathFor(key);
    const result = await build({
      stdin: { contents, resolveDir: dirname(path), loader: 'ts' },
      platform: 'node',
      format: 'cjs',
      bundle: true,
      write: false,
      nodePaths: (process.env.NODE_PATH ?? '').split(delimiter).filter(Boolean),
    });
    const module = { exports: {} };
    new Function('module', 'require', result.outputFiles[0].text)(
      module,
      createRequire(path)
    );
    modules.set(contents, module.exports);
  }
  return modules.get(contents);
}

function contracts() {
  const supplements = Object.entries(matrix.supplements).map(([name, row]) => {
    assert(
      row.areas.length &&
        row.areas.every(id => /^Z(0[1-9]|1[0-9]|2[0-4])$/.test(id)),
      name
    );
    return [name, { ...row, features: [name] }];
  });
  return [...Object.entries(matrix.behaviors), ...supplements];
}

function publicNames(source) {
  const options = {
    // Utility types such as Required<Omit<...>> must resolve before we
    // inspect members of the effective operator limits.
    lib: ['lib.es5.d.ts'],
    types: [],
    skipLibCheck: true,
    module: ts.ModuleKind.NodeNext,
  };
  const host = ts.createCompilerHost(options);
  const api = 'sdk/packages/api/index.d.ts';
  const kit = 'sdk/packages/test-kit/index.d.ts';
  const readFile = host.readFile;
  host.readFile = path =>
    path.startsWith(roots.sdk + sep) &&
    path.endsWith('.d.ts') &&
    host.fileExists(path)
      ? source(
          'sdk/' +
            path
              .slice(roots.sdk.length + 1)
              .split(sep)
              .join('/')
        )
      : readFile(path);
  const program = ts.createProgram([pathFor(api), pathFor(kit)], options, host);
  const checker = program.getTypeChecker();
  function symbols(entry) {
    const module = checker.getSymbolAtLocation(
      program.getSourceFile(pathFor(entry))
    );
    return new Map(
      checker
        .getExportsOfModule(module)
        .map(symbol => [
          symbol.name,
          symbol.flags & ts.SymbolFlags.Alias
            ? checker.getAliasedSymbol(symbol)
            : symbol,
        ])
    );
  }
  const main = symbols(api);
  const tooling = symbols(kit);
  for (const [id, row] of contracts()) {
    assert.equal(
      row.publicNames.length === 0,
      ['J04', 'J06'].includes(id),
      'public ' + id
    );
    for (const name of row.publicNames) {
      const [type, member] = name.split('.');
      const symbol = (id === 'J12' ? tooling : main).get(type);
      const label = 'public ' + id + ' ' + name;
      assert(symbol?.declarations?.length, label);
      if (member)
        assert(
          checker.getDeclaredTypeOfSymbol(symbol).getProperty(member),
          label
        );
    }
    for (const [group, entry] of Object.entries(row.includes ?? {})) {
      const union = checker.getDeclaredTypeOfSymbol(main.get(group));
      assert(
        union.isUnion() &&
          union.types.includes(
            checker.getDeclaredTypeOfSymbol(main.get(entry))
          ),
        id + ' ' + group
      );
    }
  }
  const grants = checker.getDeclaredTypeOfSymbol(main.get('Capability'));
  return grants.types.map(type => type.value).sort();
}

async function validators(source, declared) {
  const { capability, manifest } = await load('host/src/manifest.ts', source);
  const { manifestIssues } = await load(
    'sdk/packages/cli/manifest.mjs',
    source
  );
  const { base } = JSON.parse(source('sdk/test/fixtures/manifests.json'));
  const schema = JSON.parse(
    source('sdk/packages/api/affine-plugin.schema.json')
  );
  const accepts = new Ajv({ formats: { uri: true } }).compile(schema);
  assert.deepEqual(
    [...capability.options].sort(),
    declared,
    'public permission names'
  );
  for (const item of Object.values(matrix.supplements)) {
    for (const name of item.permissions ?? [])
      assert(declared.includes(name), name);
  }
  for (const name of [...declared, 'not.a.permission']) {
    const input = { ...base, sdkVersion: '1.1.0', capabilities: [name] };
    if (name === 'notes.scoped' || name === 'workspaces.cross') {
      input.capabilities.push('notes.read');
      input.requiredFeatures = ['scoped-notes'];
      input.contributes = {
        commands: [{ id: base.id + '.count', title: 'Count' }],
      };
      if (name === 'workspaces.cross') {
        input.capabilities.push('notes.scoped');
        input.requiredFeatures.push('cross-workspace-notes');
      }
    }
    const expected = name !== 'not.a.permission';
    const label = 'validator ' + name;
    assert.equal(manifest.safeParse(input).success, expected, label + ' host');
    assert.equal(manifestIssues(input).length === 0, expected, label + ' CLI');
    assert.equal(accepts(input), expected, label + ' schema');
  }
}

async function platforms(source) {
  const { compatibility, featureOverrides } = await load(
    'host/src/feature-compatibility.ts',
    source
  );
  const missingServices = featureOverrides({}).unavailable;
  assert.deepEqual(
    [...missingServices].sort(),
    [...matrix.optional].sort(),
    'No-service runtime probes'
  );
  const runtime = await load('host/src/sdk-version.ts', source);
  const catalog = ts.createSourceFile(
    'sdk-version.ts',
    source('host/src/sdk-version.ts'),
    ts.ScriptTarget.Latest
  );
  const literals = [];
  walk(catalog, node => {
    if (ts.isStringLiteral(node)) literals.push(node.text);
  });
  const inspected = new Map();
  const historical = new Set(
    Object.values(matrix.behaviors).flatMap(row => row.features)
  );
  assert.equal(historical.size, 146);
  const names = new Set([
    ...historical,
    ...matrix.earlierRuntime,
    ...Object.keys(matrix.supplements),
  ]);
  assert.equal(
    names.size,
    146 + matrix.earlierRuntime.length + Object.keys(matrix.supplements).length
  );
  assert.deepEqual(
    [...runtime.features].sort(),
    [...names].sort(),
    'Register each new runtime feature in supplements'
  );
  for (const [id, row] of contracts()) {
    assert.equal(row.features.length === 0, id === 'J12', id);
    assert.equal(new Set(row.features).size, row.features.length, id);
    assert(row.title && row.tests.length, id);
    assert(
      row.tests.some(file => file.endsWith('.test.mjs')),
      id
    );
    for (const file of row.tests) {
      if (inspected.has(file)) continue;
      const titles = [];
      inspected.set(file, titles);
      const text = source(file);
      assert(text.trim(), id + ' ' + file);
      if (file.endsWith('.test.mjs')) {
        let active = false;
        walk(
          ts.createSourceFile(
            file,
            text,
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.JS
          ),
          node => {
            if (
              ts.isCallExpression(node) &&
              ts.isIdentifier(node.expression) &&
              node.expression.text === 'test' &&
              node.arguments.length === 2
            ) {
              active = true;
              if (ts.isStringLiteral(node.arguments[0]))
                titles.push(node.arguments[0].text);
            }
          }
        );
        assert(active, 'No direct unit case for ' + id + ' in ' + file);
      }
    }
    for (const prefix of row.casePrefixes ?? []) {
      assert(
        row.tests.some(path =>
          inspected.get(path).some(test => test.startsWith(prefix))
        ),
        id + ' ' + prefix
      );
    }
  }
  for (const key of Object.keys(matrix.supplements)) {
    assert(
      source('sdk/docs/errors-and-versions.md').includes('`' + key + '`'),
      'SDK feature list ' + key
    );
  }
  for (const [key, targets] of Object.entries(matrix.masks)) {
    assert(
      names.has(key) &&
        targets.length &&
        targets.every(target => matrix.platforms.includes(target)),
      key
    );
  }
  assert(
    matrix.optional.every(key => names.has(key)),
    'Unknown optional feature'
  );
  const support = {};
  for (const key of names) {
    assert(runtime.features.has(key), 'Missing runtime feature ' + key);
    assert.equal(
      literals.filter(value => value === key).length,
      1,
      'runtime ' + key
    );
    support[key] = {};
    for (const target of matrix.platforms) {
      const allowed = (matrix.masks[key] ?? matrix.platforms).includes(target);
      const check = (overrides, recovery) => {
        const label = 'advertisement ' + key + '/' + target;
        assert.deepEqual(
          compatibility([key], target, overrides),
          {
            supported: recovery === 'none',
            missing: recovery === 'none' ? [] : [key],
            recovery,
          },
          label
        );
      };
      check(undefined, allowed ? 'none' : 'switch-platform');
      check({ unsupported: new Set([key]) }, 'update-client');
      check(
        { unavailable: new Set([key]) },
        allowed ? 'check-runtime' : 'switch-platform'
      );
      support[key][target] = !allowed
        ? 'unavailable'
        : matrix.optional.includes(key)
          ? 'optional'
          : 'advertised';
    }
  }
  return support;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

// A comment, a skipped test or an unrelated rejection must not satisfy the
// denial check. The host test job executes the actual named cases.
function denials(source) {
  assert.deepEqual(matrix.denials.map(item => item.id).sort(), [
    'A07',
    'E01',
    'H03',
    'J02',
    'X13',
  ]);
  for (const { id, path, testPrefix, call, error } of matrix.denials) {
    const file = ts.createSourceFile(
      path,
      source(path),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS
    );
    const matcher = node =>
      ts.isObjectLiteralExpression(node) &&
      node.properties.some(
        prop =>
          prop.name?.getText() === 'code' && prop.initializer?.text === error
      );
    let found = false;
    const named = file.statements.some(
      statement =>
        ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
          decl =>
            decl.name.getText() === 'denied' &&
            decl.initializer &&
            matcher(decl.initializer)
        )
    );
    for (const statement of file.statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const test = statement.expression;
      if (
        !ts.isCallExpression(test) ||
        test.expression.getText() !== 'test' ||
        test.arguments.length !== 2 ||
        !test.arguments[0].text?.startsWith(testPrefix)
      )
        continue;
      walk(test.arguments[1], node => {
        if (
          !ts.isAwaitExpression(node) ||
          !ts.isCallExpression(node.expression) ||
          node.expression.expression.getText() !== 'assert.rejects'
        )
          return;
        const [request, expected] = node.expression.arguments;
        if (
          request?.getText().replace(/\s/g, '') === call.replace(/\s/g, '') &&
          expected &&
          (matcher(expected) || (named && expected.getText() === 'denied'))
        )
          found = true;
      });
    }
    assert(found, 'denial ' + id + ' ' + path);
  }
}

async function check(source) {
  assert.equal(matrix.schemaVersion, 1);
  assert.deepEqual(matrix.platforms, [
    'web',
    'mobile',
    'desktop',
    'android',
    'ios',
  ]);
  assert.deepEqual(matrix.workspaces, ['local', 'connected']);
  assert.deepEqual(matrix.serverRoles, {
    local: ['unavailable'],
    connected: ['combined', 'split'],
  });
  assert.equal(matrix.defaultResult, 'untested');
  for (const item of matrix.evidence) {
    assert(
      item.scope &&
        ['verified', 'simulated', 'untested', 'unavailable'].includes(
          item.result
        )
    );
    if (item.platform) assert(matrix.platforms.includes(item.platform));
    for (const id of item.ids ?? [])
      assert(Object.hasOwn(matrix.behaviors, id), id);
  }
  for (const client of ['web', 'mobile', 'desktop', 'android', 'ios']) {
    assert(
      matrix.evidence.some(item => item.platform === client),
      client
    );
  }
  for (const role of matrix.serverRoles.connected) {
    assert(
      matrix.evidence.some(item => item.role === role),
      role
    );
  }
  const ids = [...'ABCDEFGHJXY'].flatMap((letter, index) =>
    Array.from(
      { length: [12, 12, 15, 10, 11, 12, 14, 13, 12, 22, 13][index] },
      (_, i) => letter + String(i + 1).padStart(2, '0')
    )
  );
  assert.deepEqual(Object.keys(matrix.behaviors).sort(), ids);
  const declared = publicNames(source);
  await validators(source, declared);
  const support = await platforms(source);
  denials(source);
  return { ...matrix, support, permissions: declared };
}

const report = await check(read);
if (flag === '--json') console.log(JSON.stringify(report));
else
  console.log(
    'Conformance passed for 146 historical behaviors and 146 mapped runtime names, ' +
      report.earlierRuntime.length +
      ' other baseline names, ' +
      Object.keys(report.supplements).length +
      ' supplemental features and ' +
      report.permissions.length +
      ' permissions.'
  );
if (flag === '--mutations') await mutations(read, check);
