import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { CapacitorConfig } from '@capacitor/cli';

const packageJson = JSON.parse(
  readFileSync(resolve(__dirname, './package.json'), 'utf-8')
);

const capServerUrl = process.env.CAP_SERVER_URL;
const allowsCleartextServer = capServerUrl?.startsWith('http://') ?? false;

interface AppConfig {
  affineVersion: string;
}

const config: CapacitorConfig & AppConfig = {
  appId: 'ir.abnoos.betteraffine',
  appName: 'BetterAFFiNE',
  webDir: 'dist',
  affineVersion: packageJson.version,
  android: {
    path: 'App',
    buildOptions: {
      keystorePath: process.env.BETTERAFFINE_KEYSTORE,
      keystorePassword: process.env.BETTERAFFINE_STORE_PASSWORD,
      keystoreAlias: process.env.BETTERAFFINE_KEY_ALIAS,
      keystoreAliasPassword: process.env.BETTERAFFINE_KEY_PASSWORD,
      releaseType: 'AAB',
    },
  },
  plugins: {
    SystemBars: {
      insetsHandling: 'css',
    },
    CapacitorHttp: {
      enabled: false,
    },
    CapacitorCookies: {
      enabled: false,
    },
  },
};

if (capServerUrl) {
  Object.assign(config, {
    server: {
      url: capServerUrl,
      cleartext: allowsCleartextServer,
    },
  });
}

export default config;
