import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import { z } from 'zod';

import { safeFetch } from '../../base/utils/ssrf';
import { readPrivateSource } from './record-private-source';

function provider(raw: string) {
  try {
    const url = new URL(raw);
    if (
      url.href === raw &&
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      !/[?#]/.test(raw) &&
      /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}$/.test(url.hostname) &&
      !/(^|\.)(?:localhost|local|internal|onion|lan|home\.arpa)$/.test(
        url.hostname
      )
    )
      return url;
  } catch {
    /* reject invalid endpoints */
  }
  return;
}
const file = z
  .object({
    version: z.literal(1),
    contact: z.string().email().max(254),
    privateKey: z
      .string()
      .min(64)
      .max(2048)
      .startsWith('-----BEGIN PRIVATE KEY-----'),
    providers: z
      .array(
        z
          .string()
          .max(512)
          .refine(raw => !!provider(raw) && raw.endsWith('/'))
      )
      .min(1)
      .max(16),
  })
  .strict();
export type PushProfile = {
  providers: string[];
  contact: string;
  privateKey: KeyObject;
  publicKey: string;
};
export async function pushProfile(): Promise<PushProfile | undefined> {
  const path = process.env.AFFINE_RECORD_PUSH_FILE;
  if (!path) return;
  try {
    const result = file.safeParse(await readPrivateSource(path, 16384));
    if (!result.success) return;
    const { contact, providers } = result.data;
    const privateKey = createPrivateKey(result.data.privateKey);
    const point = createPublicKey(privateKey).export({ format: 'jwk' });
    if (point.crv !== 'P-256' || !point.x || !point.y) return;
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(point.x, 'base64url'),
      Buffer.from(point.y, 'base64url'),
    ]).toString('base64url');
    return { contact, providers, privateKey, publicKey };
  } catch {
    return;
  }
}

export function acceptsEndpoint(profile: PushProfile, endpoint: string) {
  return (
    endpoint.length <= 2048 &&
    !!provider(endpoint) &&
    profile.providers.some(
      prefix =>
        endpoint.startsWith(prefix) &&
        /^[a-zA-Z0-9_-][a-zA-Z0-9_.:~-]*$/.test(endpoint.slice(prefix.length))
    )
  );
}

// The provider receives only a wake-up request. The browser asks the
// authenticated origin if there is still a permitted, unread notice.
export async function wakeHeaders(profile: PushProfile, endpoint: string) {
  const recipient = new URL(endpoint).origin;
  const token = await new SignJWT({})
    .setProtectedHeader({ typ: 'JWT', alg: 'ES256' })
    .setAudience(recipient)
    .setSubject('mailto:' + profile.contact)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 300)
    .sign(profile.privateKey);
  return {
    Authorization: 'vapid t=' + token + ', k=' + profile.publicKey,
    TTL: '60',
    Urgency: 'normal',
  };
}

export type PushResult = 'accepted' | 'invalid' | 'retry';
@Injectable()
export class RecordPushTransport {
  async wake(profile: PushProfile, endpoint: string): Promise<PushResult> {
    if (!acceptsEndpoint(profile, endpoint)) return 'invalid';
    const address = new URL(endpoint);
    if (address.hostname.endsWith('.invalid')) return 'retry';
    try {
      const headers = await wakeHeaders(profile, endpoint);
      const response = await safeFetch(
        address,
        { method: 'POST', headers },
        {
          timeoutMs: 1500,
          maxRedirects: 0,
          maxBytes: 4096,
          allowHttp: false,
          allowPrivateTargetOrigin: false,
          allowedHosts: [address.hostname],
          allowedHeaders: Object.keys(headers),
        }
      );
      if (response.url !== endpoint) return 'retry';
      if (response.ok) return 'accepted';
      return [404, 410].includes(response.status) ? 'invalid' : 'retry';
    } catch {
      return 'retry';
    }
  }
}
