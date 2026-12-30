import { denied, openAccess } from './access-session';
import { PluginError, storageError } from './errors';
import type { Host } from './host';
import type { IsolatedCommand, IsolatedValue } from './isolated-contract';
import { isolatedReads } from './isolated-evaluate';
import { evaluateCommand, unavailable } from './isolated-machine';
import {
  checkPackage,
  isolatedPackage,
  type IsolatedPrincipal,
} from './isolated-package';
import { showIsolatedReview } from './isolated-review';
import { isolatedStorage } from './isolated-storage';
import { abortable, bounded } from './lifetime';
import type { Entry, Options } from './plugin';

const active = new WeakSet<Host>();

/** Register strict host handlers only. Never hand a package a PluginContext,
 * live object, editor handle, account identifier or capability token. */
export function activateIsolated(host: Host, entry: Entry, options: Options) {
  const { principal, program } = isolatedPackage(host, entry);
  for (const command of program.commands) {
    host.registerHandler(entry, command.id, (...args) => {
      if (args.length)
        throw new PluginError(
          'invalid',
          'An isolated command accepts no arguments'
        );
      return execute(host, entry, options, principal, command);
    });
  }
}

async function execute(
  host: Host,
  entry: Entry,
  options: Options,
  principal: IsolatedPrincipal,
  command: IsolatedCommand
) {
  if (active.has(host))
    throw new PluginError('busy', 'An isolated command is already pending');
  const end = new AbortController();
  const account = host.dataAccount;
  const reads = isolatedReads(command);
  const scope = openAccess(
    { host, entry, check: capability => host.grants.check(entry, capability) },
    { id: host.binding.require().id },
    reads.keys.length ? ['storage'] : [],
    end.signal,
    true
  );
  const { signal } = scope;
  const check = () => {
    scope.validate();
    checkPackage(host, entry, principal);
    if (
      host.ai.isRunning() ||
      host.isShared ||
      host.dataAccount !== account ||
      !host.isOn(entry)
    )
      throw denied();
  };
  const cancel = () => end.abort(denied());
  const close = host.secrets.accountChanged.subscribe(cancel);
  const changed = host.updates.subscribe(() => {
    try {
      check();
    } catch {
      cancel();
    }
  });
  active.add(host);
  try {
    check();
    const context = { principal, account, signal, check };
    const stored = reads.keys.length
      ? await bounded(() => abortable(signal, isolatedStorage(context)))
      : { revision: null, values: new Map<string, IsolatedValue>() };
    check();
    const result = await bounded(
      () =>
        abortable(
          signal,
          evaluateCommand(
            command,
            {
              platform: reads.platform ? options.platform : null,
              features: reads.features.map(
                name => host.featureCompatibility([name]).supported
              ),
              values: reads.keys.map(key => stored.values.get(key) ?? null),
            },
            signal,
            check,
            options.isolatedRuntime?.worker
          )
        ),
      8000
    );
    check();
    const definition = entry.manifest.contributes.commands.find(
      row => row.id === command.id
    );
    if (!definition) throw denied();
    const write =
      command.save && result.save !== undefined
        ? {
            key: command.save.key,
            previous: stored.values.get(command.save.key) ?? null,
            value: result.save,
          }
        : undefined;
    const review = options.isolatedRuntime?.review ?? showIsolatedReview;
    const approved = await bounded(
      () =>
        abortable(
          signal,
          review({
            owner: principal,
            name: entry.manifest.name,
            command: { id: definition.id, title: definition.title },
            output: result.output,
            write,
            signal,
          })
        ),
      120_000
    );
    if (!write || approved !== true) return;
    check();
    await bounded(() =>
      abortable(
        signal,
        isolatedStorage(context, {
          key: write.key,
          value: write.value,
          revision: stored.revision,
        })
      )
    );
  } catch (error) {
    if (error instanceof PluginError) throw error;
    if (signal.aborted)
      throw new PluginError('closed', 'Isolated command closed');
    const storage = storageError(error);
    if (storage instanceof PluginError) throw storage;
    throw unavailable();
  } finally {
    active.delete(host);
    changed();
    close();
    end.abort();
    scope.dispose();
  }
}
