import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import Ajv from 'ajv';
import { createKeybindingsHandler } from 'tinykeys';
import ts from 'typescript';

import { loadModule } from './load-module.mjs';

// The SDK's CLI and the host validate manifests separately. A difference
// means that a plugin passes doctor and then never appears in the app, so run
// one table through both, and through the JSON Schema that editors use.
export async function checkManifests(sdk, slotProps) {
  const cli = await import(
    pathToFileURL(resolve(sdk, 'packages/cli/manifest.mjs')).href
  );
  const { capability, manifest, slotNames } =
    await loadModule('../src/manifest.ts');
  const read = file => JSON.parse(readFileSync(resolve(sdk, file), 'utf8'));
  const schema = read('packages/api/affine-plugin.schema.json');
  const matches = new Ajv({ formats: { uri: true } }).compile(schema);
  const { base, cases } = read('test/fixtures/manifests.json');
  for (const { name, set, issue, schema: expressible = true } of cases) {
    const input = { ...base, ...set };
    const host = manifest.safeParse(input);
    const cliPaths = cli.manifestIssues(input).map(({ path }) => path);
    assert.equal(host.success, issue === undefined, `Host: ${name}`);
    assert.equal(!cliPaths.length, issue === undefined, `CLI: ${name}`);
    assert.equal(
      matches(input),
      issue === undefined || !expressible,
      `JSON Schema: ${name}`
    );
    if (issue !== undefined) {
      const hostPaths = host.error.issues.flatMap(paths);
      assert(hostPaths.includes(issue), `Host: ${name}: ${hostPaths}`);
      assert(cliPaths.includes(issue), `CLI: ${name}: ${cliPaths}`);
    }
  }
  // A field the table does not mention would escape the comparison.
  const complete = cases.find(({ name }) => name === 'every field');
  assert.deepEqual(unused(manifest, { ...base, ...complete.set }), []);
  assert.deepEqual(
    schema.properties.capabilities.items.anyOf.map(item => item.const),
    capability.options
  );

  const names = slotNames.toSorted();
  assert.deepEqual(cli.slotNames.toSorted(), names);
  assert.deepEqual([...slotProps.keys()].sort(), names);
  const rendered = renderedSlots();
  assert.deepEqual([...new Set(rendered.map(({ id }) => id))].sort(), names);
  for (const { id, props, file } of rendered) {
    assert.deepEqual(props.sort(), slotProps.get(id).sort(), `${file}: ${id}`);
  }
  return {
    manifests: cases.length,
    slots: names.length,
    shortcuts: await checkShortcuts(sdk),
  };
}

// Doctor may only reject a key name that the app's own matcher ignores.
async function checkShortcuts(sdk) {
  const { checkShortcut, codes, keys } = await import(
    pathToFileURL(resolve(sdk, 'packages/cli/shortcuts.mjs')).href
  );
  const previous = globalThis.KeyboardEvent;
  globalThis.KeyboardEvent = class {
    getModifierState = () => false;
    constructor(key, code) {
      Object.assign(this, { key, code });
    }
  };
  try {
    const fires = (binding, key, code) => {
      let count = 0;
      createKeybindingsHandler({ [binding]: () => count++ })(
        new KeyboardEvent(key, code)
      );
      return count === 1;
    };
    const cases = [
      ...[...keys].flatMap(name =>
        [name, name.toLowerCase(), name.toUpperCase()].map(binding => [
          binding,
          name,
          'Other',
        ])
      ),
      ...[...codes].flatMap(name =>
        [name, name.toLowerCase()].map(binding => [binding, 'Other', name])
      ),
    ];
    for (const [binding, key, code] of cases) {
      const { errors } = checkShortcut(binding);
      if (fires(binding, key, code)) {
        assert.deepEqual(errors, [], binding);
      } else {
        const other = [...keys].some(
          name => name.toLowerCase() === binding.toLowerCase()
        );
        assert.equal(errors.length > 0, !other, binding);
      }
    }
    return cases.length;
  } finally {
    globalThis.KeyboardEvent = previous;
  }
}

function paths(issue) {
  return issue.code === 'invalid_union'
    ? issue.unionErrors.flatMap(({ issues }) => issues.flatMap(paths))
    : [issue.path.join('.')];
}

function unused(type, value, path = 'manifest') {
  const {
    innerType,
    schema,
    in: input,
    options,
    shape,
    type: item,
  } = type._def;
  if (options && !Array.isArray(value)) {
    return [];
  }
  if (Array.isArray(options) && typeof options[0] === 'object') {
    return options.flatMap(option =>
      option._def.typeName === 'ZodString' ? [] : unused(option, value, path)
    );
  }
  const inner = innerType ?? schema ?? input;
  if (inner) {
    return unused(inner, value, path);
  }
  if (typeof item === 'object') {
    return unused(item, value[0], `${path}.0`);
  }
  return shape
    ? Object.entries(shape()).flatMap(([key, field]) =>
        value[key] === undefined
          ? [`${path}.${key}`]
          : unused(field, value[key], `${path}.${key}`)
      )
    : [];
}

// The slots that core and the host actually render, with the props they pass.
function renderedSlots() {
  const frontend = resolve(import.meta.dirname, '../..');
  const found = [];
  for (const file of globSync('{core,plugin-host}/src/**/*.tsx', {
    cwd: frontend,
  })) {
    const text = readFileSync(resolve(frontend, file), 'utf8');
    if (!text.includes('<PluginSlot')) {
      continue;
    }
    const visit = node => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText() === 'PluginSlot'
      ) {
        const attributes = new Map(
          node.attributes.properties.map(property => {
            assert(ts.isJsxAttribute(property), `${file}: spread slot props`);
            return [property.name.getText(), property.initializer];
          })
        );
        const id = attributes.get('id');
        assert(id && ts.isStringLiteral(id), `${file}: computed slot name`);
        const props = [...attributes.keys()].filter(
          key => !['id', 'owner', 'only', 'key'].includes(key)
        );
        found.push({ file, id: id.text, props });
      }
      ts.forEachChild(node, visit);
    };
    visit(
      ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX
      )
    );
  }
  return found;
}
