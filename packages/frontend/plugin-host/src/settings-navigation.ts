import { z } from 'zod';

import { type AccessContext, openAccess } from './access-session';
import { isDeployment } from './deployment-mode';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { isEnabled } from './plugin';
import { secretNames } from './settings-schema';
import type { WorkspaceInfo } from './workspace';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const label = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\u202A-\u202E\u2066-\u2069]+$/u);
const section = z
  .object({
    id,
    title: label(80),
    description: label(256).optional(),
    keys: z.array(z.string().min(1).max(128)).min(1).max(24),
  })
  .strict();
const destination = z.union([
  z
    .object({
      page: z.enum(['appearance', 'shortcuts', 'about', 'extensions']),
    })
    .strict(),
  z.object({ page: z.literal('section'), id }).strict(),
]);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();

type Destination = z.infer<typeof destination>;
type Section = z.infer<typeof section>;
export type SettingsPage =
  | 'appearance'
  | 'shortcuts'
  | 'about'
  | 'workspace:preference'
  | 'backup'
  | 'integration:calendar'
  | 'integration:readwise'
  | 'plugin:manage'
  | `plugin:section:${string}`;
export type RegisteredSection = Section & {
  key: `plugin:section:${string}`;
  instance: string;
  owner: string;
  valid: () => boolean;
};

const registry = new WeakMap<Host, Map<string, RegisteredSection>>();
export function settingsSections(host: Host) {
  if (host.isShared) return [];
  return [...(registry.get(host)?.values() ?? [])].filter(item => item.valid());
}

const unavailable = () =>
  new PluginError('unavailable', 'This settings page is unavailable');
const grant = 'settings.open';

export function settingsNavigation(context: AccessContext) {
  const { host, entry } = context;
  const { lifetime, manifest } = entry;
  const owner = manifest.id;
  const keyFor = (id: string) => `plugin:section:${owner}:${id}` as const;
  const resolve = (page: Destination): SettingsPage => {
    if (page.page === 'extensions') {
      if (isDeployment()) throw unavailable();
      return 'plugin:manage';
    }
    if (page.page !== 'section') return page.page;
    const key = keyFor(page.id);
    const item = registry.get(host)?.get(key);
    if (!item?.valid()) throw unavailable();
    return item.key;
  };
  return {
    async open(
      ws: WorkspaceInfo,
      input: Destination,
      raw: z.infer<typeof options> = {}
    ): Promise<{ status: 'opened' }> {
      const to = parse<Destination>(destination, input);
      const { signal } = parse<z.infer<typeof options>>(options, raw);
      const session = openAccess(context, ws, [grant], signal, true);
      try {
        const open = host.binding.openSettingsPage;
        if (!open || host.isShared) throw unavailable();
        const page = resolve(to);
        const item = registry.get(host)?.get(page);
        const guard = () => {
          session.validate();
          if (
            host.binding.openSettingsPage !== open ||
            resolve(to) !== page ||
            registry.get(host)?.get(page) !== item
          )
            throw unavailable();
        };
        guard();
        open(page, guard);
        return { status: 'opened' };
      } finally {
        session.dispose();
      }
    },
    registerSection(ws: WorkspaceInfo, input: Section) {
      const config = parse<Section>(section, input);
      const session = openAccess(context, ws, [grant], undefined, true);
      try {
        const { keys, id } = config;
        const key = keyFor(id);
        const schema = entry.source.schema;
        const secrets = secretNames(schema);
        if (
          !entry.validate ||
          !schema?.properties ||
          new Set(keys).size !== keys.length ||
          keys.some(
            k =>
              !Object.hasOwn(schema.properties as object, k) ||
              secrets.includes(k) ||
              k === 'prototype' ||
              Object.hasOwn(Object.prototype, k)
          )
        )
          throw new PluginError(
            'invalid',
            'Select distinct, declared, non-secret settings'
          );
        const sections =
          registry.get(host) ?? new Map<string, RegisteredSection>();
        if (sections.has(key))
          throw new PluginError(
            'conflict',
            'This settings section already exists'
          );
        if (
          sections.size >= 24 ||
          [...sections.values()].filter(s => s.owner === owner).length >= 4
        )
          throw new PluginError('limit', 'Too many settings sections');
        const item: RegisteredSection = {
          ...config,
          key,
          owner,
          instance: crypto.randomUUID(),
          valid: () => {
            if (
              sections.get(key) !== item ||
              entry.source.schema !== schema ||
              host.entries.get(owner) !== entry ||
              !isEnabled(entry.status)
            )
              return false;
            try {
              session.validate();
              return true;
            } catch {
              return false;
            }
          },
        };
        session.validate();
        const dispose = () => sub.dispose();
        const sub = lifetime.add(() => {
          session.signal.removeEventListener('abort', dispose);
          session.dispose();
          if (sections.get(key) === item) {
            sections.delete(key);
            host.update();
          }
        }, 'settings-section');
        session.signal.addEventListener('abort', dispose, { once: true });
        registry.set(host, sections);
        sections.set(key, item);
        host.update();
        return sub;
      } catch (error) {
        session.dispose();
        throw error;
      }
    },
  };
}
