import configuration from './ava.config.js';

export default {
  ...configuration,
  files: ['src/__tests__/copilot/runtime-boundaries.spec.ts'],
  require: [new URL('./src/prelude.ts', import.meta.url).href],
  nodeArguments: [
    `--import=${new URL('../../../tools/cli/register.js', import.meta.url).href}`,
  ],
};
