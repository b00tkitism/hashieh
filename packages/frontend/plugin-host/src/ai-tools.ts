import {
  aiAuthorization,
  AIError,
  type AIErrorCode,
  safeAIError,
  sessionAIError,
} from './ai';
import { type AIDisplay, takeDisplay } from './ai-display';
import type {
  AIProposalHooks,
  AIProposalTicket,
  AISettledStatus,
} from './ai-proposals';
import {
  type AIJson,
  type AIToolSchema,
  compileAIToolSchema,
  copyAIJson,
  plainText,
} from './ai-schema';
import type {
  DocumentToolContext,
  ToolCall,
  ToolContext,
} from './ai-tool-context';
import type { DataContext } from './doc-handle';
import { PluginError, type PluginErrorCode } from './errors';
import { toolNetwork } from './grants';
import type { Host } from './host';
import { Signal } from './lifetime';
import type { Manifest } from './manifest';
import type { Entry, Options } from './plugin';
import { isDenied } from './read-permission';

export const toolKinds = ['read', 'propose-edit', 'propose-action'] as const;
type Dependence = 'selection' | 'document';

export type AITool = {
  id: string;
  description: string;
  kind: (typeof toolKinds)[number];
  editor?: 'page' | 'edgeless';
  inputSchema: AIToolSchema;
  /** Only needed to read. The host knows what a proposal looks like. */
  outputSchema?: AIToolSchema;
  network?: boolean;
  dependsOn?: Dependence;
  /** Does what `propose-action` suggested, once the user has agreed. */
  confirm?(input: AIJson, options: { signal: AbortSignal }): unknown;
  /** How the proposal that `run` returned for this input has ended. */
  onSettled?(status: AISettledStatus, input: AIJson): unknown;
} & (
  | {
      /** Chat can call it without an open note. Only to read. */
      scope: 'workspace';
      run(input: AIJson, context: ToolContext): unknown;
    }
  | {
      scope?: 'document';
      run(input: AIJson, context: DocumentToolContext): unknown;
    }
);

export type AIToolDescriptor = Omit<
  AITool,
  'run' | 'confirm' | 'onSettled' | 'dependsOn' | 'outputSchema'
> & {
  owner: { id: string; name: string; version: string };
  revision: string;
  /** Unknown until the plugin has started. */
  outputSchema?: AIToolSchema;
};

export type AIToolIdentity = {
  account: string;
  workspaceId: string;
  /** Missing on the page of the chat itself, which has no note. */
  docId?: string;
  sessionId: string;
  clientId: string;
  editorStateId: string;
};

/**
 * What must stay as it was when the model made the request. `session` is the
 * account, document and chat alone. `editor` is everything, also the focus.
 */
export type AIToolScope = 'session' | Dependence | 'editor';

export type AIToolInvocation = AIToolIdentity & {
  requestId: string;
  signal: AbortSignal;
  /** Without an argument, the strictest scope. */
  current(scope?: AIToolScope): boolean;
  /** Gets what the tool wants the user to see beside its result. */
  show?(display: AIDisplay): void;
};

type CompiledSchema = ReturnType<typeof compileAIToolSchema>;

/** A tool that the manifest names, perhaps before the plugin has started. */
type Declaration = {
  owner: Entry;
  descriptor: AIToolDescriptor;
  input: CompiledSchema;
  /** The first registration keeps the revision that chat already knows. */
  used?: boolean;
};

type Registration = Declaration & {
  approved(): void;
  output?: CompiledSchema;
  /** What must not change while it runs. */
  needs: AIToolScope;
  /** `applicable` keeps a tool about a note from running without one. */
  run(input: AIJson, context: ToolContext): unknown;
  confirm?: AITool['confirm'];
  onSettled?: AITool['onSettled'];
  reviewed?: DataContext;
  createContext: CreateContext;
  /** A call that is over still runs here, so there can be no other. */
  isLate?: boolean;
};

type Item = Declaration | Registration;

type Task = {
  owner: Entry;
  registration?: Registration;
  controller: AbortController;
};

export type CreateContext = (call: ToolCall) => ToolContext;

export const aiToolLimits = Object.freeze({
  perPlugin: 16,
  registered: 64,
  running: 4,
  runningPerPlugin: 2,
  inputBytes: 16_384,
  outputBytes: 65_536,
  timeoutMs: 10_000,
  graceMs: 1000,
  messageChars: 300,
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

/** Compares JSON whatever the order of its keys. */
function canonical(value: unknown) {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : 1))
        )
      : item
  );
}

const noInput = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
} as const;

const localId = (id: string) => id.slice(id.indexOf(':') + 1);
const phaseOf = (id: string) => `ai-tool:${localId(id)}`;

const isDeclared = (
  { manifest }: Entry,
  capability: Manifest['capabilities'][number]
) =>
  [...manifest.capabilities, ...(manifest.optionalCapabilities ?? [])].includes(
    capability
  );

/** What chat learns from a code that the SDK's own methods throw. */
const codes: Partial<Record<PluginErrorCode, AIErrorCode>> = {
  permission_denied: 'permission_denied',
  missing_capability: 'permission_denied',
  busy: 'busy',
  timeout: 'timeout',
  offline: 'offline',
  limit: 'limit_exceeded',
  stale: 'stale_context',
  closed: 'stale_context',
};

/**
 * What chat may know about a handler's failure. Only the text of an `invalid`
 * PluginError from the plugin is meant for it. The host's errors are of another
 * class, and their text can name parts of a note.
 */
function handlerError(error: unknown) {
  if (
    !(error instanceof Error && error.name === 'PluginError' && 'code' in error)
  ) {
    return safeAIError(error, 'tool_failed');
  }
  const { code } = error;
  if (code === 'invalid' && !(error instanceof PluginError)) {
    const { message } = error as Error;
    const text = plainText(message, aiToolLimits.messageChars);
    return new AIError(
      'invalid_request',
      text && `The plugin says: ${JSON.stringify(text)}`
    );
  }
  return new AIError(
    (Object.hasOwn(codes, String(code)) && codes[code as PluginErrorCode]) ||
      'tool_failed'
  );
}

function checkedResult(
  { output, descriptor }: Registration,
  value: unknown
): { result: AIJson; display?: AIDisplay } {
  let result: AIJson;
  try {
    result = copyAIJson(value, aiToolLimits.outputBytes);
  } catch (error) {
    throw error instanceof AIError && error.code === 'limit_exceeded'
      ? new PluginError('limit', 'The result is larger than 64 KiB', {
          cause: error,
        })
      : new PluginError('invalid', 'The result is not plain JSON', {
          cause: error,
        });
  }
  const taken =
    descriptor.kind === 'read'
      ? takeDisplay(result, output?.schema)
      : { result };
  const problem = output?.explain(taken.result);
  if (problem) {
    throw new PluginError(
      'invalid',
      `The result does not match outputSchema. ${problem}`
    );
  }
  return taken;
}

/** What the plan of a proposal can hold. The host checks the plan itself. */
const planFields = {
  'propose-edit': ['summary', 'operations', 'documents'],
  'propose-action': ['summary', 'details'],
};

/** Says at once what would otherwise stop every call of the tool. */
function assertPlanSchema(
  kind: keyof typeof planFields,
  schema: AIToolSchema
): void {
  const fields = planFields[kind];
  if (
    !('type' in schema) ||
    schema.type !== 'object' ||
    !Object.hasOwn(schema.properties, 'summary') ||
    schema.required.some(key => !fields.includes(key))
  ) {
    throw new AIError(
      'invalid_schema',
      `outputSchema: no plan of a ${kind} tool fits it. Leave outputSchema out, the host knows what a plan looks like.`
    );
  }
}

export class AITools {
  readonly changes = new Signal<void>();
  private readonly registrations = new Map<string, Registration>();
  /** By the lifetime of the entry, because each start registers anew. */
  private readonly declarations = new WeakMap<
    Entry['lifetime'],
    Map<string, Declaration | undefined>
  >();
  private readonly running = new Set<Task>();
  private readonly received = new Map<string, number>();
  private descriptionBytes = 0;
  /** How many handlers are on the call stack now. */
  private handlers = 0;

  prepareProposal?: (
    owner: Entry,
    identity: AIToolInvocation,
    tool: AIToolDescriptor,
    input: AIJson,
    output: AIJson,
    signal: AbortSignal,
    hooks: AIProposalHooks,
    context?: DataContext
  ) => AIProposalTicket | Promise<AIProposalTicket>;

  constructor(
    private readonly host: Host,
    private readonly options: Options
  ) {}

  /**
   * Whether a tool's handler called the code that runs now, also through
   * another plugin's exports. This is exact until the handler first awaits
   * something. What it does later looks like any other work of its plugin, so
   * this keeps mistakes away and is no sandbox.
   */
  isRunning() {
    return this.handlers > 0;
  }

  /** Read for a handler, with the methods that are closed to it otherwise. */
  allow<T>(read: () => T): T {
    const { handlers } = this;
    this.handlers = 0;
    try {
      return read();
    } finally {
      this.handlers = handlers;
    }
  }

  private handle<T>(run: () => T): T {
    this.handlers++;
    try {
      return run();
    } finally {
      this.handlers--;
    }
  }

  context(
    owner: Entry,
    createContext: CreateContext,
    /** What its reviewed edits go through. */
    reviewed?: DataContext
  ) {
    return {
      registerTool: (tool: AITool) =>
        this.register(owner, tool, createContext, reviewed),
    };
  }

  /** Throws once this is no longer the plugin that the user has approved. */
  installed(owner: Entry) {
    return aiAuthorization(this.host, owner, this.options);
  }

  /** Throws unless the plugin still offers the tool of a proposal. */
  assertOffered(owner: Entry, { id, revision, kind }: AIToolDescriptor) {
    const registration = this.registrations.get(id);
    if (
      registration?.owner !== owner ||
      registration.descriptor.revision !== revision ||
      owner.status !== 'active'
    ) {
      throw new AIError('tool_unavailable');
    }
    registration.approved();
    if (
      kind === 'propose-edit' &&
      !this.host.grants.has(owner, 'workspace.write')
    ) {
      throw new AIError('permission_denied');
    }
  }

  /** Undefined if the manifest's schema is too large to use. */
  private declaration(owner: Entry, localId: string) {
    const { lifetime } = owner;
    const known = this.declarations.get(lifetime) ?? new Map();
    this.declarations.set(lifetime, known);
    if (known.has(localId)) {
      return known.get(localId) as Declaration | undefined;
    }
    const { manifest } = owner;
    const tool = manifest.contributes.aiTools.find(({ id }) => id === localId);
    let declaration: Declaration | undefined;
    if (tool) {
      const { description, kind, scope, editor, network } = tool;
      try {
        const input = compileAIToolSchema(tool.inputSchema ?? noInput);
        declaration = {
          owner,
          input,
          descriptor: {
            id: `${manifest.id}:${localId}`,
            owner: {
              id: manifest.id,
              name: manifest.name,
              version: manifest.version,
            },
            revision: crypto.randomUUID(),
            description,
            kind,
            ...(scope === 'workspace' && { scope }),
            ...(editor && { editor }),
            ...(network && { network }),
            inputSchema: input.schema,
          },
        };
      } catch (error) {
        owner.problems.report(phaseOf(localId), error);
      }
    }
    known.set(localId, declaration);
    return declaration;
  }

  /** Tools of plugins that have not started. Calling one starts its plugin. */
  private waiting() {
    return [...this.host.entries.values()].flatMap(owner =>
      owner.status === 'configured'
        ? owner.manifest.contributes.aiTools.flatMap(
            ({ id }) => this.declaration(owner, id) ?? []
          )
        : []
    );
  }

  /** The manifest shows people a tool, so the code must offer the same. */
  private assertDeclared(owner: Entry, tool: AITool, input: CompiledSchema) {
    if (!owner.manifest.contributes.aiTools.length) {
      return undefined;
    }
    const declaration = this.declaration(owner, tool.id);
    if (!declaration) {
      throw new AIError(
        'invalid_request',
        `contributes.aiTools does not declare ${tool.id}.`
      );
    }
    const { descriptor } = declaration;
    const different = (
      [
        ['kind', tool.kind],
        ['description', tool.description.trim()],
        ['scope', tool.scope === 'workspace' ? tool.scope : undefined],
        ['editor', tool.editor],
        ['network', tool.network || undefined],
        ['inputSchema', input.schema],
      ] as const
    ).find(([key, value]) => canonical(descriptor[key]) !== canonical(value));
    if (different) {
      const [key] = different;
      const hint =
        key === 'inputSchema' &&
        !owner.manifest.contributes.aiTools.find(({ id }) => id === tool.id)
          ?.inputSchema
          ? ' It declares no inputSchema, which means no arguments: repeat the schema there.'
          : '';
      throw new AIError(
        'invalid_request',
        `${key} of ${tool.id} differs from contributes.aiTools.${hint}`
      );
    }
    return declaration;
  }

  private register(
    owner: Entry,
    tool: AITool,
    createContext: CreateContext,
    reviewed?: DataContext
  ) {
    if (this.isRunning()) {
      throw new AIError('permission_denied');
    }
    if (owner.lifetime.disposed) {
      throw new AIError('cancelled');
    }
    // Without the user's permission the tool stays hidden, and the plugin runs.
    if (!isDeclared(owner, 'ai.tools')) {
      throw new AIError('permission_denied');
    }
    const approved = aiAuthorization(
      this.host,
      owner,
      this.options,
      'ai.tools'
    );
    if (
      !tool ||
      typeof tool.id !== 'string' ||
      !/^[a-z][a-z0-9._-]{0,63}$/.test(tool.id) ||
      typeof tool.description !== 'string' ||
      !tool.description.trim() ||
      tool.description.length > 400 ||
      !toolKinds.includes(tool.kind) ||
      (tool.scope !== undefined &&
        !['document', 'workspace'].includes(tool.scope)) ||
      (tool.editor !== undefined &&
        !['page', 'edgeless'].includes(tool.editor)) ||
      (tool.network !== undefined && typeof tool.network !== 'boolean') ||
      (tool.dependsOn !== undefined &&
        !['selection', 'document'].includes(tool.dependsOn)) ||
      typeof tool.run !== 'function' ||
      (tool.onSettled !== undefined && typeof tool.onSettled !== 'function')
    ) {
      throw new AIError('invalid_request');
    }
    if (
      tool.scope === 'workspace' &&
      (tool.kind !== 'read' || tool.editor || tool.dependsOn)
    ) {
      throw new AIError(
        'invalid_request',
        'A tool with scope: "workspace" can only read, without editor or dependsOn.'
      );
    }
    if ((tool.kind === 'propose-action') !== !!tool.confirm) {
      throw new AIError(
        'invalid_request',
        'A tool has confirm() exactly if its kind is propose-action.'
      );
    }
    if (tool.kind === 'read' && tool.onSettled) {
      throw new AIError('invalid_request', 'Only proposals call onSettled().');
    }
    if (tool.kind === 'propose-edit' && !isDeclared(owner, 'workspace.write')) {
      throw new AIError('permission_denied');
    }
    if (tool.network && !isDeclared(owner, 'net')) {
      throw new AIError(
        'permission_denied',
        'A tool with network: true needs the net capability.'
      );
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
    const compile = (key: 'inputSchema' | 'outputSchema') => {
      try {
        return compileAIToolSchema(tool[key] as AIToolSchema);
      } catch (error) {
        const detail = error instanceof AIError ? error.detail : undefined;
        throw new AIError(
          'invalid_schema',
          detail ? `${key}: ${detail}` : `${key} is too large or not JSON.`
        );
      }
    };
    const input = compile('inputSchema');
    const output =
      tool.kind === 'read' || tool.outputSchema
        ? compile('outputSchema')
        : undefined;
    if (output && tool.kind !== 'read') {
      assertPlanSchema(tool.kind, output.schema);
    }
    if (!('type' in input.schema) || input.schema.type !== 'object') {
      throw new AIError('invalid_schema', 'inputSchema must be an object.');
    }
    const declaration = this.assertDeclared(owner, tool, input);
    const isFirst = declaration && !declaration.used;
    const descriptor: AIToolDescriptor = {
      id,
      owner: {
        id: owner.manifest.id,
        name: owner.manifest.name,
        version: owner.manifest.version,
      },
      revision: isFirst ? declaration.descriptor.revision : crypto.randomUUID(),
      description: tool.description,
      kind: tool.kind,
      ...(tool.scope === 'workspace' && { scope: tool.scope }),
      ...(tool.editor === undefined ? {} : { editor: tool.editor }),
      ...(tool.network && { network: true }),
      inputSchema: input.schema,
      ...(output && { outputSchema: output.schema }),
    };
    const registration: Registration = {
      owner,
      approved,
      input,
      output,
      descriptor,
      needs:
        tool.kind === 'propose-edit' ? 'editor' : (tool.dependsOn ?? 'session'),
      run: tool.run.bind(tool),
      confirm: tool.confirm?.bind(tool),
      onSettled: tool.onSettled?.bind(tool),
      reviewed,
      createContext,
    };
    const bytes = new TextEncoder().encode(
      JSON.stringify(descriptor)
    ).byteLength;
    if (this.descriptionBytes + bytes > aiToolLimits.outputBytes) {
      throw new AIError('limit_exceeded');
    }
    if (declaration) {
      declaration.used = true;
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
        identity.docId ?? 'none',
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
      (identity.docId !== undefined &&
        this.host.binding.activeDocId !== identity.docId) ||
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
    const active = [...this.registrations.values()].filter(
      ({ owner, isLate }) => owner.status === 'active' && !isLate
    );
    let bytes = this.descriptionBytes;
    for (const item of [...active, ...this.waiting()]) {
      const { descriptor } = item;
      try {
        this.assertApproved(item);
        if (
          !this.applicable(item, identity) ||
          (descriptor.kind !== 'read' && !this.prepareProposal)
        ) {
          continue;
        }
        if (!('approved' in item)) {
          bytes += JSON.stringify(descriptor).length;
          if (
            bytes > aiToolLimits.outputBytes ||
            tools.length >= aiToolLimits.registered
          ) {
            continue;
          }
        }
        tools.push(descriptorCopy(descriptor));
      } catch {
        continue;
      }
    }
    return tools;
  }

  private assertApproved(item: Item) {
    const approved =
      'approved' in item
        ? item.approved
        : aiAuthorization(this.host, item.owner, this.options, 'ai.tools');
    approved();
  }

  private applicable(
    { owner, descriptor }: Declaration,
    { docId }: AIToolIdentity
  ) {
    if (docId === undefined && descriptor.scope !== 'workspace') {
      return false;
    }
    const view = this.host.binding.view?.();
    if (descriptor.editor && view?.mode !== descriptor.editor) {
      return false;
    }
    return (
      descriptor.kind !== 'propose-edit' ||
      (this.host.grants.has(owner, 'workspace.write') &&
        !(
          this.host.binding.readOnly ||
          view?.host?.store.readonly ||
          this.host.binding.workspace?.openOptions?.isSharedMode
        ))
    );
  }

  private find(identity: AIToolIdentity, id: string, revision: string): Item {
    const registration = this.registrations.get(id);
    const item =
      registration?.owner.status === 'active'
        ? !registration.isLate && registration
        : this.waiting().find(({ descriptor }) => descriptor.id === id);
    if (
      !item ||
      item.descriptor.revision !== revision ||
      !this.applicable(item, identity)
    ) {
      throw new AIError('tool_unavailable');
    }
    this.assertApproved(item);
    return item;
  }

  validate(identity: AIToolIdentity, id: string, revision: string) {
    this.assertIdentity(identity);
    return this.find(identity, id, revision).owner;
  }

  /** Without links to notes that the user cannot open. */
  private reachable({ links, ...display }: AIDisplay): AIDisplay {
    const { binding } = this.host;
    const { workspace } = binding;
    const shown = links?.filter(
      ({ docId }) =>
        workspace &&
        binding.hasDocument(docId) &&
        !isDenied(binding, workspace, docId)
    );
    return { ...display, ...(shown?.length && { links: shown }) };
  }

  /** Start the plugin that declares a tool. */
  private async start(owner: Entry, id: string, revision: string) {
    void this.host.fire(`onAITool:${localId(id)}`).catch(console.error);
    await this.host.activate(owner.manifest.id);
    const registration = this.registrations.get(id);
    if (!registration) {
      owner.problems.report(
        phaseOf(id),
        new PluginError(
          'not_found',
          'The manifest declares this tool, but activate() did not register it'
        )
      );
    }
    // Activation can also have replaced the tool that chat knows.
    return registration?.descriptor.revision === revision
      ? registration
      : undefined;
  }

  async invoke(
    identity: AIToolInvocation,
    id: string,
    revision: string,
    input: unknown
  ): Promise<AIJson> {
    identity = { ...identity };
    this.assertIdentity(identity);
    const found = this.find(identity, id, revision);
    const { owner, descriptor } = found;
    const args = freeze(copyAIJson(input, aiToolLimits.inputBytes));
    const problem = found.input.explain(args);
    if (problem) {
      throw new AIError('invalid_request', problem);
    }
    if (descriptor.kind !== 'read' && !this.prepareProposal) {
      throw new AIError('unavailable');
    }
    if (
      this.running.size >= aiToolLimits.running ||
      [...this.running].filter(task => task.owner === owner).length >=
        aiToolLimits.runningPerPlugin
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
    const task: Task = { owner, controller };
    if ('approved' in found) {
      task.registration = found;
    }
    const scope =
      descriptor.kind === 'propose-edit'
        ? 'editor'
        : (task.registration?.needs ?? 'session');
    const { signal } = controller;
    const abort = () => controller.abort(new AIError('cancelled'));
    const check = () => {
      if (signal.aborted) {
        throw signal.reason;
      }
      this.assertApproved(task.registration ?? found);
      this.assertIdentity(identity);
      if (
        (task.registration &&
          this.registrations.get(id) !== task.registration) ||
        !this.applicable(found, identity) ||
        !identity.current(task.registration?.needs ?? scope)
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Start the time limit again, for the next part of the work. */
    const limit = (reason = new AIError('timeout')) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => controller.abort(reason),
        aiToolLimits.timeoutMs
      );
    };
    limit();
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
    let handler: Promise<ReturnType<typeof checkedResult>> | undefined;
    let prepared: AIProposalTicket | undefined;
    let published = false;
    let settled = true;
    try {
      try {
        await wait(() => owner.source.checkSession?.());
      } catch (error) {
        throw sessionAIError(error);
      }
      task.registration ??= await wait(() =>
        // The host has reported why it did not start.
        this.start(owner, id, revision).catch(() => undefined)
      );
      const { registration } = task;
      if (!registration) {
        throw new AIError('tool_unavailable');
      }
      check();
      if (descriptor.network && !this.host.grants.has(owner, toolNetwork)) {
        limit(
          new AIError(
            'busy',
            'The user has not yet answered whether this action may use the network. Ask them to answer, then call it again.'
          )
        );
        if (!(await wait(() => this.host.grants.request(owner, toolNetwork)))) {
          throw new AIError(
            'permission_denied',
            'The user does not let this action use the network.'
          );
        }
      }
      limit();
      const context = registration.createContext({
        signal,
        workspaceId: identity.workspaceId,
        docId: identity.docId,
        network: !!descriptor.network,
      });
      const { result: output, display } = await wait(() => {
        settled = false;
        handler = owner.timings.run(phaseOf(id), async () => {
          const result = await this.handle(() =>
            registration.run(args, context)
          );
          return checkedResult(registration, result);
        });
        handler.then(
          () => {
            settled = true;
          },
          error => {
            settled = true;
            // The chat only learns what handlerError lets through.
            if (!signal.aborted) {
              owner.lifetime.report(phaseOf(id), error);
            }
          }
        );
        return handler.catch(error => {
          throw handlerError(error);
        });
      });
      check();
      if (descriptor.kind === 'read') {
        if (display) {
          identity.show?.(this.reachable(display));
        }
        return output;
      }
      const propose = this.prepareProposal;
      if (!propose) {
        throw new AIError('unavailable');
      }
      const { confirm, onSettled, reviewed } = registration;
      prepared = await wait(() =>
        propose(
          owner,
          {
            ...identity,
            current: () => identity.current(registration.needs),
          },
          descriptorCopy(registration.descriptor),
          args,
          output,
          signal,
          { confirm, onSettled },
          reviewed
        )
      );
      check();
      const proposal = copyAIJson(prepared.value, aiToolLimits.outputBytes, 32);
      prepared.commit();
      published = true;
      return proposal;
    } catch (error) {
      throw error instanceof AIError
        ? error
        : safeAIError(error, 'tool_failed');
    } finally {
      if (!published) prepared?.dispose();
      controller.abort(new AIError('cancelled'));
      if (handler && !settled) {
        this.watchLate(task, handler);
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

  /**
   * The call is over and its result is discarded, but the handler goes on. If
   * it does not stop soon, chat cannot use this tool until it has. The plugin
   * and its other tools are not affected.
   */
  private watchLate(task: Task, handler: Promise<unknown>) {
    const { owner, registration } = task;
    const setLate = (isLate: boolean) => {
      if (registration && !!registration.isLate !== isLate) {
        registration.isLate = isLate;
        this.changes.emit();
      }
    };
    const grace = setTimeout(() => {
      this.running.delete(task);
      if (!registration || owner.lifetime.disposed) {
        return;
      }
      owner.lifetime.report(
        phaseOf(registration.descriptor.id),
        new PluginError(
          'timeout',
          'This tool still ran a second after its signal aborted. Chat cannot use it until it ends. Pass the signal to everything it waits for'
        )
      );
      setLate(true);
    }, aiToolLimits.graceMs);
    const release = () => {
      clearTimeout(grace);
      this.running.delete(task);
      setLate(false);
    };
    void handler.then(release, release);
  }
}
