import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import {
  connectionFields,
  connectionLabel,
  type ConnectionProfile,
  syncPolicy,
} from '@affine/realtime/record-connection';
import { recordId, recordIdentity, recordKey } from '@affine/realtime/records';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { safeFetch } from '../../base/utils/ssrf';
import {
  mapsFields,
  nativeSignature,
  receiveMapping,
  sendMapping,
} from './record-adapters';
import { readPrivateSource } from './record-private-source';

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
    sync: syncPolicy.optional(),
    receive: direction
      .extend({ adapter: receiveMapping.optional() })
      .optional(),
    send: direction
      .extend({ url: endpoint, adapter: sendMapping.optional() })
      .optional(),
  })
  .strict()
  .refine(profile => !!profile.receive || !!profile.send)
  .refine(profile => mapsFields(profile.receive) && mapsFields(profile.send))
  .refine(profile => {
    if (profile.sync && (!profile.receive || !profile.send)) return false;
    return [profile.receive, profile.send].every(
      d => !d?.adapter || !!d.adapter.binding === !!profile.sync
    );
  });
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

export async function readProfiles(): Promise<ProviderProfile[] | undefined> {
  const path = process.env.AFFINE_RECORD_CONNECTIONS_FILE;
  if (!path) return [];
  const result = settings.safeParse(await readPrivateSource(path, fileBytes));
  if (result.success) return result.data.profiles;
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
    ...(profile.sync ? { sync: profile.sync } : {}),
    ...(send?.adapter || receive?.adapter ? { mapped: true } : {}),
    ...(send ? { origin: new URL(send.url).origin } : {}),
  };
}

function signature(
  key: string,
  direction: 'in' | 'out',
  id: string,
  revision: string,
  time: string,
  body: Buffer,
  algorithm: 'sha256' | 'sha512'
) {
  return createHmac(algorithm, Buffer.from(key, 'hex'))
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
    mac.length > 128
  )
    return false;
  const { algorithm, encoding } =
    profile.receive.adapter?.signature ?? nativeSignature;
  const expected = signature(
    profile.receive.key,
    'in',
    profile.id,
    revision,
    time,
    body,
    algorithm
  );
  const supplied = Buffer.from(mac, encoding);
  return (
    supplied.length === expected.length &&
    supplied.toString(encoding) === mac &&
    timingSafeEqual(expected, supplied)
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
    if (response.status === 409 && response.url === target.href)
      return 'conflict' as const;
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
  const headers = sender.adapter?.signature ?? nativeSignature;
  const mac = signature(
    sender.key,
    'out',
    profile.id,
    revision,
    time,
    Buffer.from(payload),
    headers.algorithm
  );
  const timeout = Math.min(1800, Math.floor(deadline - Date.now()));
  if (timeout <= 0) return false;
  try {
    return await transport.post(
      sender.url,
      {
        'content-type': 'application/json',
        'x-affine-connection': profile.id,
        [headers.revision]: revision,
        [headers.timestamp]: time,
        [headers.signature]: mac.toString(headers.encoding),
      },
      payload,
      timeout
    );
  } catch {
    return false;
  }
}
