import * as loader from '@blocksuite/affine/ext-loader';
import * as std from '@blocksuite/affine/std';
import * as gfx from '@blocksuite/affine/std/gfx';
import * as inline from '@blocksuite/affine/std/inline';
import * as store from '@blocksuite/affine/store';
import * as signals from '@preact/signals-core';
import * as infra from '@toeverything/infra';
import * as lit from 'lit';
import * as asyncDirective from 'lit/async-directive.js';
import * as decorators from 'lit/decorators.js';
import * as directive from 'lit/directive.js';
import * as directiveHelpers from 'lit/directive-helpers.js';
import * as asyncAppendDirective from 'lit/directives/async-append.js';
import * as asyncReplaceDirective from 'lit/directives/async-replace.js';
import * as cacheDirective from 'lit/directives/cache.js';
import * as chooseDirective from 'lit/directives/choose.js';
import * as classMapDirective from 'lit/directives/class-map.js';
import * as guardDirective from 'lit/directives/guard.js';
import * as ifDefinedDirective from 'lit/directives/if-defined.js';
import * as joinDirective from 'lit/directives/join.js';
import * as keyedDirective from 'lit/directives/keyed.js';
import * as liveDirective from 'lit/directives/live.js';
import * as mapDirective from 'lit/directives/map.js';
import * as rangeDirective from 'lit/directives/range.js';
import * as refDirective from 'lit/directives/ref.js';
import * as repeatDirective from 'lit/directives/repeat.js';
import * as styleMapDirective from 'lit/directives/style-map.js';
import * as templateContentDirective from 'lit/directives/template-content.js';
import * as unsafeHtmlDirective from 'lit/directives/unsafe-html.js';
import * as unsafeMathmlDirective from 'lit/directives/unsafe-mathml.js';
import * as unsafeSvgDirective from 'lit/directives/unsafe-svg.js';
import * as untilDirective from 'lit/directives/until.js';
import * as whenDirective from 'lit/directives/when.js';
import * as litStatic from 'lit/static-html.js';
import * as react from 'react';
import * as compiler from 'react/compiler-runtime';
import * as jsxDev from 'react/jsx-dev-runtime';
import * as jsx from 'react/jsx-runtime';
import * as reactDom from 'react-dom';
import * as client from 'react-dom/client';
import * as yjs from 'yjs';
import * as zod from 'zod';

import type { SharedModule } from './module-versions';

// React's production build leaves jsxDEV out. Libraries published with
// development JSX still call it.
const jsxDevRuntime: Pick<typeof jsxDev, 'Fragment' | 'jsxDEV'> = {
  Fragment: jsx.Fragment,
  jsxDEV:
    jsxDev.jsxDEV ??
    ((type, props, key, isStatic) =>
      (isStatic ? jsx.jsxs : jsx.jsx)(type, props, key)),
};

// Only evaluated when the app has plugins. AFFiNE itself uses nearly all of
// these, so entries cost little more than their names.
export const modules = Object.freeze({
  react,
  'react/jsx-runtime': jsx,
  'react/jsx-dev-runtime': jsxDevRuntime,
  'react/compiler-runtime': compiler,
  'react-dom': reactDom,
  'react-dom/client': client,
  lit,
  'lit/decorators.js': decorators,
  'lit/directive.js': directive,
  'lit/async-directive.js': asyncDirective,
  'lit/directive-helpers.js': directiveHelpers,
  'lit/static-html.js': litStatic,
  'lit/directives/async-append.js': asyncAppendDirective,
  'lit/directives/async-replace.js': asyncReplaceDirective,
  'lit/directives/cache.js': cacheDirective,
  'lit/directives/choose.js': chooseDirective,
  'lit/directives/class-map.js': classMapDirective,
  'lit/directives/guard.js': guardDirective,
  'lit/directives/if-defined.js': ifDefinedDirective,
  'lit/directives/join.js': joinDirective,
  'lit/directives/keyed.js': keyedDirective,
  'lit/directives/live.js': liveDirective,
  'lit/directives/map.js': mapDirective,
  'lit/directives/range.js': rangeDirective,
  'lit/directives/ref.js': refDirective,
  'lit/directives/repeat.js': repeatDirective,
  'lit/directives/style-map.js': styleMapDirective,
  'lit/directives/template-content.js': templateContentDirective,
  'lit/directives/unsafe-html.js': unsafeHtmlDirective,
  'lit/directives/unsafe-mathml.js': unsafeMathmlDirective,
  'lit/directives/unsafe-svg.js': unsafeSvgDirective,
  'lit/directives/until.js': untilDirective,
  'lit/directives/when.js': whenDirective,
  yjs,
  '@preact/signals-core': signals,
  zod,
  '@toeverything/infra': infra,
  '@blocksuite/affine/ext-loader': loader,
  '@blocksuite/affine/std': std,
  '@blocksuite/affine/std/gfx': gfx,
  '@blocksuite/affine/std/inline': inline,
  '@blocksuite/affine/store': store,
}) satisfies Record<SharedModule, unknown>;
