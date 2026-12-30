import {
  createECDH,
  createPrivateKey,
  createPublicKey,
  ECDH,
  type KeyObject,
} from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { encrypt } from 'http_ece';
import { SignJWT } from 'jose';
import { z } from 'zod';

import { safeFetch } from '../../base/utils/ssrf';
import { readPrivateSource } from './record-private-source';

export const nativePlatform = z.enum(['android', 'linux']);
export type NativePlatform = z.infer<typeof nativePlatform>;
const nativeDistributors = z
  .object({
    android: z
      .string()
      .max(255)
      .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/)
      .optional(),
    linux: z
      .string()
      .max(255)
      .regex(
        /^org\.unifiedpush\.Distributor\.[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/
      )
      .optional(),
  })
  .strict();

export const subscriptionKeys = z
  .object({
    p256dh: z
      .string()
      .regex(/^[A-Za-z0-9_-]{87}$/)
      .refine(raw => {
        try {
          const bytes = Buffer.from(raw, 'base64url');
          return (
            bytes[0] === 4 &&
            bytes.toString('base64url') === raw &&
            ECDH.convertKey(
              bytes,
              'prime256v1',
              undefined,
              'base64url',
              'uncompressed'
            ) === raw
          );
        } catch {
          return false;
        }
      }),
    auth: z
      .string()
      .regex(/^[A-Za-z0-9_-]{22}$/)
      .refine(
        raw => Buffer.from(raw, 'base64url').toString('base64url') === raw
      ),
  })
  .strict();
export type SubscriptionKeys = z.infer<typeof subscriptionKeys>;

// RFC 8291. The native distributor receives only an encrypted fixed wake,
// never a claim credential, account, workspace, ticket or record identifier.
export function encryptedWake(keys: SubscriptionKeys) {
  const sender = createECDH('prime256v1');
  sender.generateKeys();
  return Uint8Array.from(
    encrypt(Buffer.from('wake'), {
      version: 'aes128gcm',
      privateKey: sender,
      dh: keys.p256dh,
      authSecret: keys.auth,
      rs: 4096,
    })
  );
}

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
    native: nativeDistributors.optional(),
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
  native?: z.infer<typeof nativeDistributors>;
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
    const { contact, providers, native } = result.data;
    const privateKey = createPrivateKey(result.data.privateKey);
    const point = createPublicKey(privateKey).export({ format: 'jwk' });
    if (point.crv !== 'P-256' || !point.x || !point.y) return;
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(point.x, 'base64url'),
      Buffer.from(point.y, 'base64url'),
    ]).toString('base64url');
    return { contact, providers, privateKey, publicKey, native };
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
  async wake(
    profile: PushProfile,
    endpoint: string,
    keys?: SubscriptionKeys
  ): Promise<PushResult> {
    if (!acceptsEndpoint(profile, endpoint)) return 'invalid';
    const address = new URL(endpoint);
    if (address.hostname.endsWith('.invalid')) return 'retry';
    try {
      const headers = {
        ...(await wakeHeaders(profile, endpoint)),
        ...(keys
          ? {
              'Content-Type': 'application/octet-stream',
              'Content-Encoding': 'aes128gcm',
            }
          : {}),
      };
      const response = await safeFetch(
        address,
        {
          method: 'POST',
          headers,
          ...(keys ? { body: encryptedWake(keys) } : {}),
        },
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
