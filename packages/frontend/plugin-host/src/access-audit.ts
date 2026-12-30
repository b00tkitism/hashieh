import {
  type AccessActivity,
  type AccessReceipt,
  type AccessStatus,
  recordAccess,
} from './access-audit-store';
import type { Proposal } from './confirmed-change';
import { PluginError } from './errors';
import type { GrantAudit } from './grants';
import type { Host } from './host';
import { capability } from './manifest';
import type { NetworkTrace } from './net';
import type { SignInTrace } from './oauth';
import type { Entry } from './plugin';

// The audit never receives request headers, request or response bodies,
// notification text, OAuth codes, note identifiers, paths or filenames.
function destinations(value: string | URL) {
  try {
    const url = value instanceof URL ? value : new URL(value);
    if (['https:', 'http:', 'ws:', 'wss:'].includes(url.protocol) && url.host)
      return [url.host];
  } catch {
    // Invalid requests can still be counted without retaining the input.
  }
  return [];
}

export function auditGrants(host: Host): GrantAudit {
  return (entry, name, status) => {
    const network = name.startsWith('net:');
    const permission = network ? 'net' : name;
    const value =
      permission === 'ai.tools.network'
        ? permission
        : capability.safeParse(permission).data;
    if (!value) return;
    recordAccess(host, entry, {
      kind: 'permission',
      status,
      permissions: [value],
      ...(network && { hosts: destinations('https://' + name.slice(4)) }),
    });
  };
}

export function auditActivation(host: Host, entry: Entry) {
  try {
    const permissions = entry.manifest.capabilities.filter(name =>
      host.grants.has(entry, name)
    );
    if (permissions.length)
      recordAccess(host, entry, {
        kind: 'activation',
        status: 'granted',
        permissions,
      });
  } catch {
    // Access history must never turn a successful activation into a failure.
  }
}

export function failedAccess(
  error: unknown
): 'refused' | 'cancelled' | 'failed' {
  try {
    if (error instanceof Error && error.name === 'AbortError')
      return 'cancelled';
    if (
      error instanceof PluginError &&
      (error.code === 'permission_denied' ||
        error.code === 'missing_capability')
    )
      return 'refused';
  } catch {
    // User code can throw a proxy.
  }
  return 'failed';
}

export function auditNetwork(host: Host, entry: Entry) {
  return (kind: 'fetch' | 'socket'): NetworkTrace => {
    let patch: AccessReceipt | undefined;
    const hosts: string[] = [];
    return {
      visit(url) {
        const [name] = destinations(url);
        if (!name || hosts.at(-1) === name || hosts.length >= 21) return;
        hosts.push(name);
        if (!patch)
          patch = recordAccess(host, entry, { kind, status: 'started', hosts });
      },
      finish(status) {
        if (patch) patch({ hosts, status });
        else recordAccess(host, entry, { kind, status });
      },
    };
  };
}

export function auditSignIn(host: Host, entry: Entry) {
  return (): SignInTrace => {
    const end = recordAccess(host, entry, {
      kind: 'signin',
      status: 'started',
    });
    return {
      provider: name => end({ hosts: [name] }),
      finished: () => end({ status: 'finished' }),
      failed: error => end({ status: failedAccess(error) }),
    };
  };
}

export function auditExternal(
  host: Host,
  entry: Entry,
  url: string,
  open: () => void
) {
  const end = recordAccess(host, entry, {
    kind: 'external',
    status: 'started',
    hosts: typeof url === 'string' ? destinations(url) : [],
  });
  try {
    open();
    end({ status: 'finished' });
  } catch (error) {
    end({ status: failedAccess(error) });
    throw error;
  }
}

// Only fixed operation codes cross this boundary. In particular a command,
// a member, a linked note and a private directory never become destinations.
export function reviewedAction(proposal: Proposal): Partial<AccessActivity> {
  const action = proposal.kind;
  switch (proposal.kind) {
    case 'membership':
    case 'invitation-link':
      return {
        action,
        detail: proposal.action,
        hosts: destinations(proposal.origin),
      };
    case 'publish':
    case 'change-mode':
    case 'copy-link':
    case 'revoke-link':
      return { action, hosts: destinations(proposal.url) };
    case 'copy-request':
      return {
        action,
        hosts: proposal.destinationOrigin
          ? destinations(proposal.destinationOrigin)
          : [],
      };
    case 'native-export':
    case 'canvas-export':
      return { action, detail: proposal.format };
    case 'native-action':
    case 'document-grant':
      return { action, detail: proposal.action };
    case 'layout-close':
    case 'sync-retry':
      return { action, detail: proposal.target };
    default:
      return { action };
  }
}

export function finalAccess(value: unknown): AccessStatus {
  try {
    const status =
      value && typeof value === 'object'
        ? (Object.getOwnPropertyDescriptor(value, 'status')?.value as unknown)
        : value;
    if (status === 'cancelled' || status === 'skipped' || status === 'failed')
      return status;
    if (status === 'conflict' || status === 'stale') return 'failed';
  } catch {
    return 'failed';
  }
  return 'finished';
}

export async function auditOperation<T>(
  host: Host,
  entry: Entry,
  kind: 'workspace' | 'backup',
  action: 'choose' | 'open' | 'create' | 'export' | 'import' | 'recover',
  run: (review: (address?: string, approved?: boolean) => void) => Promise<T>
) {
  const end = recordAccess(host, entry, { kind, action, status: 'started' });
  try {
    const output = await run((address, approved) => {
      end({
        ...(address && { hosts: destinations(address) }),
        ...(approved && { status: 'approved' as const, approved: true }),
      });
    });
    end({ status: output === null ? 'cancelled' : finalAccess(output) });
    return output;
  } catch (error) {
    end({ status: failedAccess(error) });
    throw error;
  }
}
