// Private driver for record-push-linux.py. The packaging API and account
// broker are synthetic, while the shipped host adapter runs as-is.
import { fileURLToPath } from 'node:url';

import { loadModule } from './load-module.mjs';

const origin = process.argv[2];
const action = process.argv[3];
if (!/^https:\/\/127\.0\.0\.1:[0-9]+$/.test(origin))
  throw new Error('Expected private fixture');
Object.defineProperty(process, 'resourcesPath', {
  value: fileURLToPath(new URL('../native', import.meta.url)),
});
const { desktopRecordPush, forgetDesktopRecordPush } = await loadModule(
  '../src/desktop-record-push.ts',
  {},
  { electron: { app: { isPackaged: true, getVersion: () => '0.27.5' } } }
);
let calls = 0;
const invoke = desktopRecordPush(async endpoint => {
  if (action === 'cancel' && ++calls === 2)
    await forgetDesktopRecordPush(endpoint);
  return endpoint === origin ? 'synthetic-active-login' : null;
});
if (action === 'signout') {
  await forgetDesktopRecordPush(origin);
  console.log('{}');
} else {
  const result = await invoke(
    {},
    {
      action: action === 'cancel' ? 'enable' : action,
      account: 'fixture',
      origin,
    }
  );
  console.log(JSON.stringify(result));
}
