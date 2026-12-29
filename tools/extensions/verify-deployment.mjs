// Compare release outputs to the operator's catalog without evaluating any
// application code. The pack must be one string in one lazy renderer chunk.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';

import { deploymentPack } from './deployment-pack.mjs';

export function verifyDeployment(
  catalog,
  directories,
  { absent = false } = {}
) {
  if (!catalog || !directories.length) {
    throw new Error(
      'Usage: node tools/extensions/verify-deployment.mjs [--absent] <catalog> <dist> [<dist> ...]'
    );
  }
  const expected = deploymentPack(catalog);
  const empty = deploymentPack(undefined);
  const { entries, files } = JSON.parse(expected);
  if (!Object.keys(files).length) throw new Error('Empty deployment');
  return directories.map(directory => {
    const dist = resolve(directory);
    const matches = [];
    for (const file of readdirSync(dist, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!file.isFile() || !file.name.endsWith('.js')) continue;
      const path = join(file.parentPath, file.name);
      const content = readFileSync(path, 'utf8');
      // A stale deployment can share no hashes at all with the expected one.
      // Only parse chunks with a possible JSON envelope, in either JS quoting.
      if (!/\{\\?"entries\\?":\[/.test(content)) continue;
      const source = ts.createSourceFile(
        file.name,
        content,
        ts.ScriptTarget.Latest,
        false,
        ts.ScriptKind.JS
      );
      let count = 0;
      const visit = node => {
        if (
          ts.isStringLiteralLike(node) &&
          node.text.startsWith('{"entries":[') &&
          node.text.includes('],"files":{')
        ) {
          // A client built without a catalog still has a lazy loader. Only
          // its exact empty value is harmless. Keep visiting later literals.
          if (absent && node.text === empty) return;
          if (absent || node.text !== expected)
            throw new Error(`Unexpected deployment in ${file.name}`);
          if (
            /^(?:index|main|shell|popup|backgroundWorker)\.|\.worker\./.test(
              file.name
            )
          ) {
            throw new Error(
              `Deployment leaked into an entry or worker: ${file.name}`
            );
          }
          count++;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (!count) continue;
      if (count !== 1) throw new Error(`Unexpected deployment in ${file.name}`);
      matches.push(file.name);
    }
    if (absent) return { directory, packages: 0, files: 0 };
    if (matches.length !== 1) {
      throw new Error(
        `Expected one matching deployment chunk in ${dist}, found ${matches.length}`
      );
    }
    return {
      directory,
      chunk: matches[0],
      packages: entries.length,
      files: Object.keys(files).length,
    };
  });
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const absent = process.argv[2] === '--absent';
  const [catalog, ...directories] = process.argv.slice(absent ? 3 : 2);
  for (const result of verifyDeployment(catalog, directories, { absent })) {
    if (absent) {
      console.log(`${result.directory}: no embedded deployment`);
      continue;
    }
    console.log(
      `${result.directory}: ${result.packages} packages, ${result.files} distinct files, verified in ${result.chunk}`
    );
  }
}
