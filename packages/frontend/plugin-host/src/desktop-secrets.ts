import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { app, safeStorage } from 'electron';

import type { SecretRequest, SecretResponse } from '../types/preload';

const field = (plugin: string, account: string, key: string) =>
  JSON.stringify([plugin, account, key]);

function encrypted() {
  // macOS can ask for the Keychain password here, so wait for the first use.
  if (process.platform !== 'linux') {
    return true;
  }
  return (
    safeStorage.isEncryptionAvailable() &&
    safeStorage.getSelectedStorageBackend() !== 'basic_text'
  );
}

function requireKey() {
  if (!encrypted() || !safeStorage.isEncryptionAvailable()) {
    throw new Error('No system key store');
  }
}

/**
 * Plugin credentials of this desktop profile, each encrypted with a key from
 * the operating system. Only the owner's plugin, account and key names are
 * readable in the file.
 */
class DesktopSecrets {
  private readonly path = join(app.getPath('userData'), 'plugin-secrets.json');
  private values?: Map<string, string>;
  private queue: Promise<unknown> = Promise.resolve();

  run(request: SecretRequest): Promise<SecretResponse> {
    const result = this.queue.then(() => this.answer(request));
    this.queue = result;
    return result;
  }

  // Electron sends only the text of an error to the page, so return a code.
  private async answer(request: SecretRequest): Promise<SecretResponse> {
    try {
      return { ok: true, ...(await this.handle(request)) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return {
        ok: false,
        code: code === 'ENOSPC' || code === 'EDQUOT' ? 'quota' : 'unavailable',
      };
    }
  }

  private async handle(request: SecretRequest) {
    if (request.type === 'encrypted') {
      return { encrypted: encrypted() };
    }
    const values = await this.read();
    if (request.type === 'clear') {
      const { plugin, account } = request;
      await this.change(next => {
        for (const name of next.keys()) {
          const [owner, scope] = JSON.parse(name);
          if (
            owner === plugin &&
            (account === undefined || account === scope)
          ) {
            next.delete(name);
          }
        }
      });
      return {};
    }
    const { plugin, account } = request;
    if (request.type === 'keys') {
      const keys = [...values.keys()].flatMap(name => {
        const [owner, scope, key]: string[] = JSON.parse(name);
        return owner === plugin && account === scope ? [key] : [];
      });
      return { keys };
    }
    const name = field(plugin, account, request.key);
    if (request.type === 'delete') {
      await this.change(next => next.delete(name));
      return {};
    }
    requireKey();
    if (request.type === 'set') {
      const value = safeStorage.encryptString(request.value).toString('base64');
      await this.change(next => next.set(name, value));
      return {};
    }
    const saved = values.get(name);
    try {
      return {
        value: saved && safeStorage.decryptString(Buffer.from(saved, 'base64')),
      };
    } catch {
      // The profile was copied from another computer or user, whose key is not
      // here. The plugin has to ask for the credential again.
      return {};
    }
  }

  private async read() {
    if (!this.values) {
      let text = '{}';
      try {
        text = await readFile(this.path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      this.values = new Map(entries(text));
    }
    return this.values;
  }

  private async change(edit: (next: Map<string, string>) => void) {
    const next = new Map(await this.read());
    edit(next);
    if (!next.size && !this.values?.size) {
      return;
    }
    const temporary = this.path + '.tmp';
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(temporary, JSON.stringify(Object.fromEntries(next)), {
      mode: 0o600,
      flush: true,
    });
    await rename(temporary, this.path);
    this.values = next;
  }
}

function entries(text: string): [string, string][] {
  try {
    const saved: unknown = JSON.parse(text);
    return Object.entries(saved ?? {}).filter(([name, value]) => {
      const owner: unknown = JSON.parse(name);
      return (
        typeof value === 'string' && Array.isArray(owner) && owner.length === 3
      );
    });
  } catch {
    // Unreadable values cannot be recovered. The next write replaces them.
    return [];
  }
}

let secrets: DesktopSecrets | undefined;

export function desktopSecrets(request: SecretRequest) {
  return (secrets ??= new DesktopSecrets()).run(request);
}
