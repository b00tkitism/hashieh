import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import debug from 'debug';

import { buildType } from './release-type.ts';

const log = debug('affine:make-env');

const __dirname = fileURLToPath(new URL('.', import.meta.url));

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const ROOT = path.resolve(__dirname, '..');

const stableBuild = buildType === 'stable';
const productName = stableBuild ? 'BetterAFFiNE' : `BetterAFFiNE-${buildType}`;
const icons = path.join(REPO_ROOT, 'tools/extensions/icons');
const icoPath = path.join(icons, 'app.ico');
const iconX64PngPath = path.join(icons, '64.png');
const iconX512PngPath = path.join(icons, '512.png');
const icnsPath = path.join(icons, 'app.icns');
const iconPngPath = path.join(icons, '1024.png');
const iconUrl = process.env.BETTERAFFINE_ICON_URL;

log(`buildType=${buildType}, productName=${productName}, icoPath=${icoPath}`);

const {
  values: { arch, platform },
} = parseArgs({
  options: {
    arch: {
      type: 'string',
      description: 'The architecture to build for',
      default: process.arch,
    },
    platform: {
      type: 'string',
      description: 'The platform to build for',
      default: process.platform,
    },
  },
  allowPositionals: true,
  strict: false,
});

log(`parsed args: arch=${arch}, platform=${platform}`);

const appIdMap = {
  internal: 'ir.abnoos.betteraffine.internal',
  canary: 'ir.abnoos.betteraffine.canary',
  beta: 'ir.abnoos.betteraffine.beta',
  stable: 'ir.abnoos.betteraffine',
};

export {
  appIdMap,
  arch,
  buildType,
  icnsPath,
  iconPngPath,
  iconUrl,
  iconX64PngPath,
  iconX512PngPath,
  icoPath,
  platform,
  productName,
  REPO_ROOT,
  ROOT,
  stableBuild,
};
