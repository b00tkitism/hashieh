// ctx.ui of the host for the page of a browser test, with the style sheets of
// AFFiNE. Texts are their keys.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { Lifetime } from './lifetime';
      import { markerStyle } from './marker-style';
      import { platformUI } from './platform-ui';
      import { settingsStyle } from './settings-style';
      import { ui } from './ui';
      const lifetime = new Lifetime();
      Object.assign(window, {
        lifetime,
        ui: { ...ui(lifetime), ...platformUI(lifetime) },
        settingsStyle,
        markerStyle,
      });
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  write: false,
  logLevel: 'error',
  plugins: [
    {
      name: 'i18n',
      setup(builder) {
        builder.onResolve({ filter: /^@affine\/i18n$/ }, () => ({
          path: 'i18n',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const I18n = new Proxy({}, {
            get: (_, key) => values =>
              [key.split('.').slice(2).join('.'), ...Object.values(values ?? {})].join(' '),
          });`,
        }));
      },
    },
  ],
});
export const styles = await Promise.all(
  [
    '../../../../node_modules/@toeverything/theme/dist/style.css',
    '../../component/src/theme/global.css',
  ].map(path => readFile(resolve(import.meta.dirname, path), 'utf8'))
);
/** Sets `ui`, `lifetime` and two style sheets on the window. */
export const script = outputFiles[0].text;
