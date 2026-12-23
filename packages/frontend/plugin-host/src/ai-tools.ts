import { aiAuthorization, AIError, safeAIError, sessionAIError } from './ai';
import type { AIProposalTicket } from './ai-proposals';
import {
  type AIJson,
  type AIToolSchema,
  compileAIToolSchema,
  copyAIJson,
} from './ai-schema';
import type { Host } from './host';
import { Signal } from './lifetime';
import type { Entry, Options } from './plugin';

export type AIToolContext = {
  readonly signal: AbortSignal;
  readonly workspaceId: string;
  readonly docId: string;
};

export type AITool = {
  id: string;
  description: string;
  kind: 'read' | 'propose-edit';
  editor?: 'page' | 'edgeless';
  inputSchema: AIToolSchema;
  outputSchema: AIToolSchema;
  run(input: AIJson, context: AIToolContext): AIJson | Promise<AIJson>;
};

export type AIToolDescriptor = Omit<AITool, 'run'> & {
  owner: { id: string; name: string; version: string };
  revision: string;
};

export type AIToolIdentity = {
  account: string;
  workspaceId: string;
  docId: string;
  sessionId: string;
  clientId: string;
  editorStateId: string;
};

export type AIToolInvocation = AIToolIdentity & {
  requestId: string;
  signal: AbortSignal;
  current(): boolean;
};

type Registration = {
  owner: Entry;
  descriptor: AIToolDescriptor;
  approved(): void;
  input: ReturnType<typeof compileAIToolSchema>;
  output: ReturnType<typeof compileAIToolSchema>;
  run: AITool['run'];
};

export const aiToolLimits = Object.freeze({
  perPlugin: 16,
  registered: 64,
  running: 4,
  runningPerPlugin: 2,
  inputBytes: 16_384,
  outputBytes: 65_536,
  timeoutMs: 10_000,
});

function descriptorCopy(value: AIToolDescriptor): AIToolDescriptor {
  return copyAIJson(value, aiToolLimits.outputBytes, 32) as AIToolDescriptor;
}

function freeze(value: AIJson): AIJson {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

export class AITools {
  readonly changes = new Signal<void>();
  private readonly registrations = new Map<string, Registration>();
  private readonly running = new Set<{
    owner: Entry;
    registration: Registration;
    controller: AbortController;
  }>();
  private readonly received = new Map<string, number>();
  private descriptionBytes = 0;

  prepareProposal?: (
    owner: Entry,
    identity: AIToolInvocation,
    tool: AIToolDescriptor,
    input: AIJson,
    output: AIJson,
    signal: AbortSignal
  ) => AIProposalTicket | Promise<AIProposalTicket>;

  constructor(
    private readonly host: Host,
    private readonly options: Options
  ) {}

  isRunning(owner: Entry) {
    return [...this.running].some(task => task.owner === owner);
  }

  /** Resolves when the tools that this plugin runs now are over. */
  ended(owner: Entry) {
    const running = [...this.running].filter(task => task.owner === owner);
    return Promise.all(
      running.map(async ({ controller: { signal } }) => {
        if (!signal.aborted) {
          await new Promise(resolve =>
            signal.addEventListener('abort', resolve, { once: true })
          );
        }
      })
    );
  }

  context(owner: Entry) {
    return { registerTool: (tool: AITool) => this.register(owner, tool) };
  }

  private register(owner: Entry, tool: AITool) {
    if (this.isRunning(owner)) {
      throw new AIError('permission_denied');
    }
    const approved = aiAuthorization(
      this.host,
      owner,
      this.options,
      'ai.tools'
    );
    approved();
    if (
      !tool ||
      typeof tool.id !== 'string' ||
      !/^[a-z][a-z0-9._-]{0,63}$/.test(tool.id) ||
      typeof tool.description !== 'string' ||
      !tool.description.trim() ||
      tool.description.length > 400 ||
      !['read', 'propose-edit'].includes(tool.kind) ||
      (tool.editor !== undefined &&
        !['page', 'edgeless'].includes(tool.editor)) ||
      typeof tool.run !== 'function'
    ) {
      throw new AIError('invalid_request');
    }
    if (
      tool.kind === 'propose-edit' &&
      !this.host.grants.has(owner, 'workspace.write')
    ) {
      throw new AIError('permission_denied');
    }
    const id = `${owner.manifest.id}:${tool.id}`;
    if (this.registrations.has(id)) {
      throw new AIError('invalid_request');
    }
    const owned = [...this.registrations.values()].filter(
      item => item.owner === owner
    ).length;
    if (
      owned >= aiToolLimits.perPlugin ||
      this.registrations.size >= aiToolLimits.registered
    ) {
      throw new AIError('limit_exceeded');
    }
    let input: ReturnType<typeof compileAIToolSchema>;
    let output: ReturnType<typeof compileAIToolSchema>;
    try {
      input = compileAIToolSchema(tool.inputSchema);
      output = compileAIToolSchema(tool.outputSchema);
      if (!('type' in input.schema) || input.schema.type !== 'object') {
        throw new AIError('invalid_schema');
      }
    } catch {
      throw new AIError('invalid_schema');
    }
    const descriptor: AIToolDescriptor = {
      id,
      owner: {
        id: owner.manifest.id,
        name: owner.manifest.name,
        version: owner.manifest.version,
      },
      revision: crypto.randomUUID(),
      description: tool.description,
      kind: tool.kind,
      ...(tool.editor === undefined ? {} : { editor: tool.editor }),
      inputSchema: input.schema,
      outputSchema: output.schema,
    };
    const registration = {
      owner,
      approved,
      input,
      output,
      descriptor,
      run: tool.run,
    };
    const bytes = new TextEncoder().encode(
      JSON.stringify(descriptor)
    ).byteLength;
    if (this.descriptionBytes + bytes > aiToolLimits.outputBytes) {
      throw new AIError('limit_exceeded');
    }
    this.descriptionBytes += bytes;
    this.registrations.set(id, registration);
    const disposable = owner.lifetime.add(() => {
      if (this.registrations.get(id) === registration) {
        this.registrations.delete(id);
        this.descriptionBytes -= bytes;
      }
      for (const task of this.running) {
        if (task.registration === registration) {
          task.controller.abort(new AIError('tool_unavailable'));
        }
      }
      this.changes.emit();
    }, 'ai-tool');
    this.changes.emit();
    return disposable;
  }

  private assertIdentity(identity: AIToolIdentity) {
    if (
      [
        identity.account,
        identity.workspaceId,
        identity.docId,
        identity.sessionId,
        identity.clientId,
        identity.editorStateId,
      ].some(value => typeof value !== 'string' || !value || value.length > 256)
    ) {
      throw new AIError('invalid_request');
    }
    if (
      !identity.account ||
      this.host.aiAccount !== identity.account ||
      this.host.binding.current?.id !== identity.workspaceId ||
      this.host.binding.activeDocId !== identity.docId ||
      !identity.sessionId ||
      !identity.clientId ||
      !identity.editorStateId
    ) {
      throw new AIError('stale_context');
    }
  }

  list(identity: AIToolIdentity): AIToolDescriptor[] {
    this.assertIdentity(identity);
    const tools: AIToolDescriptor[] = [];
    for (const item of this.registrations.values()) {
      try {
        item.approved();
        if (
          item.owner.status !== 'active' ||
          !this.applicable(item) ||
          (item.descriptor.kind === 'propose-edit' && !this.prepareProposal)
        ) {
          continue;
        }
        tools.push(descriptorCopy(item.descriptor));
      } catch {
        continue;
      }
    }
    return tools;
  }

  private applicable(registration: Registration) {
    const view = this.host.binding.view?.();
    if (
      registration.descriptor.editor &&
      view?.mode !== registration.descriptor.editor
    ) {
      return false;
    }
    return (
      registration.descriptor.kind !== 'propose-edit' ||
      !(
        this.host.binding.readOnly ||
        view?.host?.store.readonly ||
        this.host.binding.workspace?.openOptions?.isSharedMode
      )
    );
  }

  validate(identity: AIToolIdentity, id: string, revision: string) {
    this.assertIdentity(identity);
    const registration = this.registrations.get(id);
    if (
      !registration ||
      registration.descriptor.revision !== revision ||
      registration.owner.status !== 'active' ||
      !this.applicable(registration)
    ) {
      throw new AIError('tool_unavailable');
    }
    registration.approved();
    return registration.owner;
  }

  async invoke(
    identity: AIToolInvocation,
    id: string,
    revision: string,
    input: unknown
  ): Promise<AIJson> {
    identity = { ...identity };
    this.assertIdentity(identity);
    const registration = this.registrations.get(id);
    if (
      !registration ||
      registration.descriptor.revision !== revision ||
      registration.owner.status !== 'active' ||
      !this.applicable(registration)
    ) {
      throw new AIError('tool_unavailable');
    }
    registration.approved();
    const args = freeze(copyAIJson(input, aiToolLimits.inputBytes));
    if (!registration.input.validate(args)) {
      throw new AIError('invalid_request');
    }
    if (
      registration.descriptor.kind === 'propose-edit' &&
      !this.prepareProposal
    ) {
      throw new AIError('unavailable');
    }
    if (
      this.running.size >= aiToolLimits.running ||
      [...this.running].filter(task => task.owner === registration.owner)
        .length >= aiToolLimits.runningPerPlugin
    ) {
      throw new AIError('busy');
    }
    for (const [key, expiresAt] of this.received) {
      if (expiresAt <= Date.now()) {
        this.received.delete(key);
      }
    }
    if (
      typeof identity.requestId !== 'string' ||
      !identity.requestId ||
      identity.requestId.length > 200
    ) {
      throw new AIError('invalid_request');
    }
    if (this.received.has(identity.requestId)) {
      throw new AIError('duplicate_request');
    }
    if (this.received.size >= 256) {
      throw new AIError('busy');
    }
    this.received.set(identity.requestId, Date.now() + 60_000);
    const controller = new AbortController();
    const task = { owner: registration.owner, registration, controller };
    const { signal } = controller;
    const abort = () => controller.abort(new AIError('cancelled'));
    const check = () => {
      if (signal.aborted) {
        throw signal.reason;
      }
      registration.approved();
      this.assertIdentity(identity);
      if (
        this.registrations.get(id) !== registration ||
        !this.applicable(registration) ||
        !identity.current()
      ) {
        throw new AIError('stale_context');
      }
    };
    const recheck = () => {
      try {
        check();
      } catch (error) {
        controller.abort(safeAIError(error, 'stale_context'));
      }
    };
    identity.signal.addEventListener('abort', abort, { once: true });
    if (identity.signal.aborted) {
      abort();
    }
    const off = [
      this.host.updates.subscribe(recheck),
      this.host.binding.activeChanged.subscribe(recheck),
    ];
    const timer = setTimeout(
      () => controller.abort(new AIError('timeout')),
      aiToolLimits.timeoutMs
    );
    const monitor = setInterval(recheck, 100);
    const wait = <T>(run: () => T | PromiseLike<T>) =>
      new Promise<T>((resolve, reject) => {
        const interrupted = () => {
          signal.removeEventListener('abort', interrupted);
          reject(signal.reason);
        };
        if (signal.aborted) {
          interrupted();
          return;
        }
        signal.addEventListener('abort', interrupted, { once: true });
        Promise.resolve()
          .then(() => {
            check();
            return run();
          })
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', interrupted));
      });
    this.running.add(task);
    let handler: Promise<AIJson> | undefined;
    let prepared: AIProposalTicket | undefined;
    let published = false;
    let settled = true;
    try {
      try {
        await wait(() => registration.owner.source.checkSession?.());
      } catch (error) {
        throw sessionAIError(error);
      }
      check();
      const result = await wait(() => {
        settled = false;
        handler = Promise.resolve().then(() => {
          check();
          return registration.owner.timings.run(
            `ai-tool:${id.slice(id.indexOf(':') + 1)}`,
            () =>
              registration.run(
                args,
                Object.freeze({
                  signal,
                  workspaceId: identity.workspaceId,
                  docId: identity.docId,
                })
              )
          );
        });
        handler.then(
          () => {
            settled = true;
          },
          error => {
            settled = true;
            // The chat only learns that the tool failed.
            if (!signal.aborted) {
              registration.owner.lifetime.report(
                `ai-tool:${id.slice(id.indexOf(':') + 1)}`,
                error
              );
            }
          }
        );
        return handler;
      });
      check();
      const output = copyAIJson(result, aiToolLimits.outputBytes);
      if (!registration.output.validate(output)) {
        throw new AIError('tool_failed');
      }
      if (registration.descriptor.kind === 'read') {
        return output;
      }
      const propose = this.prepareProposal;
      if (!propose) {
        throw new AIError('unavailable');
      }
      prepared = await wait(() =>
        propose(
          registration.owner,
          identity,
          descriptorCopy(registration.descriptor),
          args,
          output,
          signal
        )
      );
      check();
      const proposal = copyAIJson(prepared.value, aiToolLimits.outputBytes);
      prepared.commit();
      published = true;
      return proposal;
    } catch (error) {
      throw safeAIError(error, 'tool_failed');
    } finally {
      if (!published) prepared?.dispose();
      controller.abort(new AIError('cancelled'));
      if (handler && !settled) {
        const grace = setTimeout(() => {
          try {
            if (!settled) {
              this.host.fail(
                registration.owner,
                new AIError('tool_failed'),
                'ai-tool'
              );
            }
          } finally {
            this.running.delete(task);
          }
        }, 1000);
        const release = () => {
          clearTimeout(grace);
          this.running.delete(task);
        };
        void handler.then(release, release);
      } else {
        this.running.delete(task);
      }
      clearTimeout(timer);
      clearInterval(monitor);
      identity.signal.removeEventListener('abort', abort);
      for (const dispose of off) {
        dispose();
      }
    }
  }
}
