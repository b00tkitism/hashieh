import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { app, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';

import type { RecordPushRequest, RecordPushResponse } from '../types/preload';

const unsupported: RecordPushResponse = {
  native: 'linux',
  supported: false,
  transport: 'unavailable',
  permission: 'unsupported',
  enabled: false,
};
const request = z
  .object({
    action: z.enum(['status', 'enable', 'disable']),
    origin: z.string().max(2048),
    account: z.string().min(1).max(512),
  })
  .strict();
const status = z
  .object({
    native: z.literal('linux'),
    transport: z.enum(['configured', 'disabled', 'unavailable']),
    supported: z.boolean(),
    permission: z.enum(['unsupported', 'default', 'granted', 'denied']),
    enabled: z.boolean(),
  })
  .strict();
type Authorize = (origin: string) => Promise<string | null>;

// Never finish an in-flight registration against a replaced account. A
// failed token refresh can itself initiate cleanup while authorize() waits.
const active = new Map<string, Set<AbortController>>();
const signingOut = new Map<string, Promise<void>>();

function installed() {
  // A transient AppImage mount cannot be used for D-Bus service activation.
  return (
    process.platform === 'linux' &&
    app.isPackaged &&
    !process.env.APPIMAGE &&
    !process.env.FLATPAK_ID &&
    !process.env.SNAP
  );
}

// The one-shot helper owns its Secret Service credential and D-Bus token.
// Only the Electron main process can authorize a new registration. The
// renderer receives a validated status and never receives either secret.
async function invoke(
  input: RecordPushRequest | { action: 'signout'; origin: string },
  authorize?: Authorize,
  signal?: AbortSignal
): Promise<RecordPushResponse> {
  const { origin, action } = input;
  if (
    !installed() ||
    !origin.startsWith('https://') ||
    new URL(origin).origin !== origin
  )
    return unsupported;
  const helper = join(process.resourcesPath, 'record-push.py');
  const child = spawn('/usr/bin/python3', ['-I', helper, 'client'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: action === 'signout' ? 8000 : 24000,
    killSignal: 'SIGKILL',
    signal,
  });
  const result = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  let reply: RecordPushResponse | undefined;
  try {
    child.stdin.write(JSON.stringify(input) + '\n');
    let calls = 0;
    for await (const line of lines) {
      if (line.length > 8192 || reply) return unsupported;
      const data = JSON.parse(line);
      if (data.result) {
        reply = status.parse(data.result);
        continue;
      }
      const body = data.server;
      if (
        !body ||
        !authorize ||
        input.action === 'signout' ||
        ++calls > 2 ||
        (body.action !== 'status' && body.action !== action)
      )
        return unsupported;
      const token = await authorize(origin);
      signal?.throwIfAborted();
      if (!token) return unsupported;
      const res = await fetch(origin + '/api/extension-push/native', {
        headers: {
          'Content-Type': 'application/json',
          'X-Affine-Client-Kind': 'native',
          'X-Affine-Record-Push': '1',
          'X-Affine-Version': app.getVersion(),
          Authorization: 'Bearer ' + token,
        },
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.any([
          AbortSignal.timeout(6000),
          ...(signal ? [signal] : []),
        ]),
        body: JSON.stringify({
          ...body,
          account: input.account,
          platform: 'linux',
        }),
      });
      const response = res.ok ? await res.json() : null;
      child.stdin.write(JSON.stringify(response) + '\n');
    }
    return (await result) && reply ? reply : unsupported;
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
}

export function desktopRecordPush(authorize: Authorize) {
  return async (_event: IpcMainInvokeEvent, input: RecordPushRequest) => {
    try {
      const parsed = request.parse(input);
      if (signingOut.has(parsed.origin)) return unsupported;
      const pending = active.get(parsed.origin) ?? new Set<AbortController>();
      const controller = new AbortController();
      active.set(parsed.origin, pending);
      pending.add(controller);
      try {
        return await invoke(parsed, authorize, controller.signal);
      } finally {
        pending.delete(controller);
        if (!pending.size) active.delete(parsed.origin);
      }
    } catch {
      return unsupported;
    }
  };
}

export async function forgetDesktopRecordPush(endpoint: string) {
  if (!installed()) return;
  const origin = new URL(endpoint).origin;
  const previous = signingOut.get(origin);
  if (previous) return previous;
  for (const controller of active.get(origin) ?? []) controller.abort();
  const cleanup = invoke({ action: 'signout', origin }).then(
    () => {},
    () => {}
  );
  signingOut.set(origin, cleanup);
  try {
    await cleanup;
  } finally {
    signingOut.delete(origin);
  }
}
