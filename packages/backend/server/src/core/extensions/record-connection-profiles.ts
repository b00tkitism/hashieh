import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';

import {
  connectionFields,
  connectionLabel,
  type ConnectionProfile,
} from '@affine/realtime/record-connection';
import { recordId, recordIdentity, recordKey } from '@affine/realtime/records';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { safeFetch } from '../../base/utils/ssrf';

const fileBytes = 256 * 1024;
const key = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .refine(value => !/^0+$/.test(value));
const direction = z
  .object({ key, fields: connectionFields.refine(fields => fields.length > 0) })
  .strict();
const endpoint = z
  .string()
  .max(2048)
  .refine(raw => {
    try {
      const url = new URL(raw);
      const labels = url.hostname.split('.');
      return (
        url.protocol === 'https:' &&
        url.href === raw &&
        !url.username &&
        !url.password &&
        !url.port &&
        !url.search &&
        !url.hash &&
        !raw.includes('?') &&
        !raw.includes('#') &&
        labels.length > 1 &&
        url.hostname.length <= 253 &&
        labels.every(part =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)
        ) &&
        /^[a-z]{2,63}$/.test(labels[labels.length - 1]) &&
        !/(^|\.)(?:localhost|local|internal|onion|lan|home\.arpa)$/.test(
          url.hostname
        )
      );
    } catch {
      return false;
    }
  });
const configured = z
  .object({
    id: recordId,
    workspaceId: recordIdentity.shape.workspaceId,
    ownerId: recordIdentity.shape.accountId,
    extensionId: recordIdentity.shape.extensionId,
    type: recordKey,
    service: connectionLabel,
    account: connectionLabel,
    expiresAt: z.number().int().positive().max(8640000000000000),
    receive: direction.optional(),
    send: direction.extend({ url: endpoint }).optional(),
  })
  .strict()
  .refine(profile => !!profile.receive || !!profile.send);
const settings = z
  .object({ version: z.literal(1), profiles: z.array(configured).max(256) })
  .strict()
  .refine(({ profiles }) => {
    const ids = new Set<string>(),
      keys = new Set<string>();
    for (const entry of profiles) {
      if (ids.has(entry.id)) return false;
      ids.add(entry.id);
      for (const grant of [entry.receive, entry.send]) {
        if (!grant) continue;
        if (keys.has(grant.key)) return false;
        keys.add(grant.key);
      }
    }
    return true;
  });

export type ProviderProfile = z.infer<typeof configured>;

/** The operator file is deliberately outside the runtime config system.
 * Read a fresh, bounded snapshot every time. Never log validation input. */
export async function readProfiles(): Promise<ProviderProfile[] | undefined> {
  const path = process.env.AFFINE_RECORD_CONNECTIONS_FILE;
  if (!path) return [];
  try {
    if (
      !isAbsolute(path) ||
      resolve(path) !== path ||
      (await realpath(path)) !== path ||
      path.startsWith(resolve(env.projectRoot, 'static') + sep) ||
      !process.getuid ||
      !constants.O_NOFOLLOW
    )
      return;
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const meta = await file.stat();
      if (
        !meta.isFile() ||
        meta.nlink !== 1 ||
        (meta.uid !== 0 && meta.uid !== process.getuid()) ||
        (meta.mode & 0o077) !== 0 ||
        meta.size < 1 ||
        meta.size > fileBytes
      )
        return;
      const buffer = Buffer.alloc(meta.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== meta.size) return;
      const result = settings.safeParse(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            buffer.subarray(0, bytesRead)
          )
        )
      );
      if (result.success) return result.data.profiles;
    } finally {
      await file.close();
    }
  } catch {
    // Do not surface filesystem locations, payloads, profiles or keys.
  }
  return undefined;
}

export function profileHash(profile: ProviderProfile) {
  return createHash('sha256').update(JSON.stringify(profile)).digest('hex');
}

export function publicProfile(profile: ProviderProfile): ConnectionProfile {
  const { id, service, account, expiresAt, send, receive } = profile;
  return {
    id,
    service,
    account,
    expiresAt,
    receive: receive?.fields ?? [],
    send: send?.fields ?? [],
    ...(send ? { origin: new URL(send.url).origin } : {}),
  };
}

function signature(
  key: string,
  direction: 'in' | 'out',
  id: string,
  revision: string,
  time: string,
  body: Buffer
) {
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(['v1', direction, id, revision, time, ''].join('\n'))
    .update(body)
    .digest();
}

export function verifiedIncoming(
  profile: ProviderProfile,
  revision: string,
  time: string,
  mac: string,
  body: Buffer
) {
  if (
    !profile.receive ||
    !/^\d{13}$/.test(time) ||
    Math.abs(Date.now() - Number(time)) > 300000 ||
    !/^[a-f0-9]{64}$/.test(mac)
  )
    return false;
  return timingSafeEqual(
    signature(profile.receive.key, 'in', profile.id, revision, time, body),
    Buffer.from(mac, 'hex')
  );
}

/** Only an operator-approved HTTPS URL can reach the native DNS and IP
 * policy. The reserved test domain cannot initiate even a DNS lookup. */
@Injectable()
export class ConnectionTransport {
  async post(
    url: string,
    headers: Record<string, string>,
    payload: string,
    timeoutMs: number
  ) {
    const target = new URL(url);
    if (target.hostname.endsWith('.invalid')) return false;
    const response = await safeFetch(
      target,
      { method: 'POST', headers, body: payload },
      {
        timeoutMs,
        maxRedirects: 0,
        maxBytes: 8192,
        allowHttp: false,
        allowPrivateTargetOrigin: false,
        allowedHosts: [target.hostname],
        allowedHeaders: Object.keys(headers),
      }
    );
    return response.ok && response.url === target.href;
  }
}

export async function deliver(
  transport: ConnectionTransport,
  profile: ProviderProfile,
  revision: string,
  payload: string,
  deadline: number
) {
  const sender = profile.send;
  if (!sender || Buffer.byteLength(payload) > 64 * 1024) return false;
  const time = Date.now().toString();
  const mac = signature(
    sender.key,
    'out',
    profile.id,
    revision,
    time,
    Buffer.from(payload)
  );
  const timeout = Math.min(1800, Math.floor(deadline - Date.now()));
  if (timeout <= 0) return false;
  try {
    return await transport.post(
      sender.url,
      {
        'content-type': 'application/json',
        'x-affine-connection': profile.id,
        'x-affine-connection-revision': revision,
        'x-affine-timestamp': time,
        'x-affine-signature': mac.toString('hex'),
      },
      payload,
      timeout
    );
  } catch {
    return false;
  }
}
