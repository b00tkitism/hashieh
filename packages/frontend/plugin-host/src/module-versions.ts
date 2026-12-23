// The copies of these packages that AFFiNE runs. Plugins read them through
// ctx.env.modules. The SDK's upgrade check compares them with the ranges it
// promises, and registry.test.mjs with the installed packages.
const packages = {
  react: '19.2.1',
  'react-dom': '19.2.1',
  lit: '3.3.0',
  yjs: '13.6.21',
  '@preact/signals-core': '1.8.0',
  zod: '3.25.76',
};
const { react, lit } = packages;

/** The version behind every entry of shared.ts. */
export const moduleVersions = (affine: string) =>
  Object.freeze({
    react,
    'react/jsx-runtime': react,
    'react/jsx-dev-runtime': react,
    'react/compiler-runtime': react,
    'react-dom': packages['react-dom'],
    'react-dom/client': packages['react-dom'],
    lit,
    'lit/decorators.js': lit,
    'lit/directive.js': lit,
    'lit/async-directive.js': lit,
    'lit/directive-helpers.js': lit,
    'lit/static-html.js': lit,
    'lit/directives/async-append.js': lit,
    'lit/directives/async-replace.js': lit,
    'lit/directives/cache.js': lit,
    'lit/directives/choose.js': lit,
    'lit/directives/class-map.js': lit,
    'lit/directives/guard.js': lit,
    'lit/directives/if-defined.js': lit,
    'lit/directives/join.js': lit,
    'lit/directives/keyed.js': lit,
    'lit/directives/live.js': lit,
    'lit/directives/map.js': lit,
    'lit/directives/range.js': lit,
    'lit/directives/ref.js': lit,
    'lit/directives/repeat.js': lit,
    'lit/directives/style-map.js': lit,
    'lit/directives/template-content.js': lit,
    'lit/directives/unsafe-html.js': lit,
    'lit/directives/unsafe-mathml.js': lit,
    'lit/directives/unsafe-svg.js': lit,
    'lit/directives/until.js': lit,
    'lit/directives/when.js': lit,
    yjs: packages.yjs,
    '@preact/signals-core': packages['@preact/signals-core'],
    zod: packages.zod,
    '@toeverything/infra': affine,
    '@blocksuite/affine/ext-loader': affine,
    '@blocksuite/affine/std': affine,
    '@blocksuite/affine/std/gfx': affine,
    '@blocksuite/affine/std/inline': affine,
    '@blocksuite/affine/store': affine,
  });
export type SharedModule = keyof ReturnType<typeof moduleVersions>;
