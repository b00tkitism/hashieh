import { AIError } from './ai-error';
import {
  type AIJson,
  type AIToolSchema,
  compileAIToolSchema,
  copyAIJson,
  plainText,
} from './ai-schema';

export type AIUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
};

export type AIToolCall = { id: string; name: string; input: AIJson };

export type AIMessage =
  | { role: 'user'; content: string; attachments?: readonly Blob[] }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: readonly AIToolCall[];
    }
  | { role: 'tool'; toolCallId: string; content: string; isError?: boolean };

export type AIChatTool = {
  id: string;
  description: string;
  inputSchema: AIToolSchema;
};

export type AIChatContent = {
  messages: readonly AIMessage[];
  instructions?: string;
  tools?: readonly AIChatTool[];
  responseSchema?: AIToolSchema;
  attachments?: readonly Blob[];
};

export type AIChatEvent =
  | { type: 'text'; text: string }
  | ({ type: 'tool-call' } & AIToolCall)
  | { type: 'object'; value: AIJson }
  | { type: 'finish'; reason: 'stop' | 'tool-calls'; usage?: AIUsage };

/** What an adapter sends: checked, detached and with its files read. */
export type AIChatInput = {
  instructions?: string;
  messages: readonly (
    | {
        role: 'user';
        content: string;
        files?: readonly { mimeType: string; data: string }[];
      }
    | {
        role: 'assistant';
        content: string;
        toolCalls?: readonly AIToolCall[];
      }
    | { role: 'tool'; toolCallId: string; content: string; isError?: boolean }
  )[];
  tools?: readonly AIChatTool[];
  responseSchema?: AIToolSchema;
  maxOutputChars: number;
};

const limits = {
  messages: 256,
  tools: 32,
  files: 16,
  fileBytes: 10_485_760,
  toolInputBytes: 65_536,
};
const fileTypes = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
];

const invalid = (detail: string) =>
  new AIError('invalid_request', plainText(detail, 300));

function list(value: unknown, maximum: number, name: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid(`${name}: expected an array.`);
  if (value.length > maximum) {
    throw new AIError('limit_exceeded', `${name}: at most ${maximum}.`);
  }
  return value as unknown[];
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string') throw invalid(`${name}: expected a string.`);
  return value;
}

/** A file from another window is not an instance of this window's `Blob`. */
const isBlob = (value: unknown): value is Blob =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Blob).arrayBuffer === 'function' &&
  typeof (value as Blob).type === 'string' &&
  Number.isSafeInteger((value as Blob).size);

const mimeType = (file: Blob) => file.type.split(';')[0].trim().toLowerCase();

async function base64(file: Blob) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary);
}

/**
 * Checks a chat before anything is sent, and copies it, so that later changes
 * by the plugin have no effect. Errors name the place, never the content.
 */
export function prepareChat(request: AIChatContent) {
  if (!request || typeof request !== 'object') throw invalid('No request.');
  let size = 0;
  let fileCount = 0;
  let fileBytes = 0;
  const files = (value: unknown, name: string) =>
    list(value, limits.files, name).map((file, index) => {
      if (!isBlob(file)) throw invalid(`${name}[${index}]: expected a Blob.`);
      if (!fileTypes.includes(mimeType(file))) {
        throw invalid(`${name}[${index}]: expected ${fileTypes.join(', ')}.`);
      }
      if (!file.size) throw invalid(`${name}[${index}]: empty file.`);
      fileBytes += file.size;
      fileCount++;
      if (fileCount > limits.files || fileBytes > limits.fileBytes) {
        throw new AIError('limit_exceeded', 'At most 16 files and 10 MB.');
      }
      return file;
    });

  type Prepared = Exclude<AIChatInput['messages'][number], { role: 'user' }>;
  type User = { role: 'user'; content: string; blobs: Blob[] };
  const messages: (User | Prepared)[] = [];
  /** Calls of the last assistant message that still need a result. */
  let open = new Set<string>();
  const source = list(request.messages, limits.messages, 'messages');
  if (!source.length) throw invalid('messages: expected at least one.');
  for (const [index, value] of source.entries()) {
    const at = `messages[${index}]`;
    if (!value || typeof value !== 'object') {
      throw invalid(`${at}: expected an object.`);
    }
    const message = value as AIMessage;
    const content = string(message.content, `${at}.content`);
    size += content.length;
    if (message.role === 'tool') {
      const { toolCallId, isError } = message;
      if (!open.delete(toolCallId)) {
        throw invalid(`${at}: no tool call before it waits for this result.`);
      }
      messages.push({
        role: 'tool',
        toolCallId,
        content,
        ...(isError ? { isError: true } : {}),
      });
      continue;
    }
    if (open.size) throw invalid(`${at}: a tool call before it has no result.`);
    if (message.role === 'user') {
      const blobs = files(message.attachments, `${at}.attachments`);
      messages.push({ role: 'user', content, blobs });
    } else if (message.role === 'assistant') {
      const calls = list(message.toolCalls, limits.tools, `${at}.toolCalls`);
      const toolCalls = calls.map((item, position) => {
        const { id, name, input } = (item ?? {}) as Partial<AIToolCall>;
        const place = `${at}.toolCalls[${position}]`;
        if (typeof id !== 'string' || !id || id.length > 256) {
          throw invalid(`${place}.id: expected the ID that the model gave.`);
        }
        if (open.has(id)) throw invalid(`${place}.id: not unique.`);
        open.add(id);
        const copy = copyAIJson(input, limits.toolInputBytes);
        if (!copy || typeof copy !== 'object' || Array.isArray(copy)) {
          throw invalid(`${place}.input: expected an object.`);
        }
        size += JSON.stringify(copy).length;
        return { id, name: toolId(name, place), input: copy };
      });
      if (!content && !toolCalls.length) {
        throw invalid(`${at}: expected text or tool calls.`);
      }
      messages.push({
        role: 'assistant',
        content,
        ...(toolCalls.length ? { toolCalls } : {}),
      });
    } else {
      throw invalid(
        `${at}.role: expected user, assistant or tool. Use instructions for the system.`
      );
    }
  }
  if (open.size) throw invalid('messages: a tool call has no result.');
  if (messages.at(-1)?.role === 'assistant') {
    throw invalid('messages: expected a user or tool message at the end.');
  }
  const attached = files(request.attachments, 'attachments');
  if (attached.length) {
    const last = messages.findLast(message => message.role === 'user');
    if (!last) throw invalid('attachments: there is no user message.');
    last.blobs.push(...attached);
  }
  for (const [index, message] of messages.entries()) {
    if (
      message.role === 'user' &&
      !message.content.trim() &&
      !message.blobs.length
    ) {
      throw invalid(`messages[${index}]: expected text or a file.`);
    }
  }

  const checks = new Map<string, ReturnType<typeof compileAIToolSchema>>();
  const tools = list(request.tools, limits.tools, 'tools').map(
    (value, index): AIChatTool => {
      const tool = (value ?? {}) as Partial<AIChatTool>;
      const id = toolId(tool.id, `tools[${index}]`);
      if (checks.has(id)) throw invalid(`tools[${index}].id: not unique.`);
      const description = string(
        tool.description,
        `tools[${index}].description`
      );
      if (!description.trim() || description.length > 1000) {
        throw invalid(`tools[${index}].description: expected 1 to 1000.`);
      }
      const check = compileAIToolSchema(tool.inputSchema);
      if (!('type' in check.schema) || check.schema.type !== 'object') {
        throw new AIError('invalid_schema', 'A tool takes an object.');
      }
      checks.set(id, check);
      size += description.length + JSON.stringify(check.schema).length;
      return { id, description, inputSchema: check.schema };
    }
  );
  const answer =
    request.responseSchema === undefined
      ? undefined
      : compileAIToolSchema(request.responseSchema);
  if (answer) size += JSON.stringify(answer.schema).length;
  const instructions =
    request.instructions === undefined
      ? ''
      : string(request.instructions, 'instructions');
  size += instructions.length;

  return {
    size,
    hasSchema: !!answer,
    /** Reads the files. */
    async input(maxOutputChars: number): Promise<AIChatInput> {
      return {
        ...(instructions ? { instructions } : {}),
        messages: await Promise.all(
          messages.map(async message => {
            if (message.role !== 'user') return message;
            const { content, blobs } = message;
            const read = blobs.map(async file => ({
              mimeType: mimeType(file),
              data: await base64(file),
            }));
            return {
              role: 'user' as const,
              content,
              ...(blobs.length ? { files: await Promise.all(read) } : {}),
            };
          })
        ),
        ...(tools.length ? { tools } : {}),
        ...(answer ? { responseSchema: answer.schema } : {}),
        maxOutputChars,
      };
    },
    /** Checks a call of the model. The plugin runs it without looking. */
    toolCall(id: string, name: string, input: unknown): AIToolCall {
      const check = checks.get(name);
      if (!check) {
        throw new AIError(
          'invalid_output',
          'The model called a tool that was not offered.'
        );
      }
      return {
        id,
        name,
        input: checked(check, input, limits.toolInputBytes, name),
      };
    },
    answer(value: unknown): AIJson {
      if (!answer) throw new AIError('provider');
      return checked(answer, value, 1_048_576, 'Answer');
    },
  };
}

function toolId(value: unknown, place: string) {
  if (typeof value !== 'string' || !/^[a-z][\w.:-]{0,63}$/i.test(value)) {
    throw invalid(
      `${place}: expected an ID of up to 64 letters, digits, ".", ":", "_" and "-".`
    );
  }
  return value;
}

function checked(
  check: ReturnType<typeof compileAIToolSchema>,
  value: unknown,
  maximumBytes: number,
  subject: string
) {
  if (value === undefined) {
    throw new AIError('invalid_output', `${subject}: not valid JSON.`);
  }
  let copy: AIJson;
  try {
    copy = copyAIJson(value, maximumBytes);
  } catch {
    throw new AIError('invalid_output', `${subject}: too large or too deep.`);
  }
  const problem = check.explain(copy);
  if (problem) throw new AIError('invalid_output', `${subject}: ${problem}.`);
  return copy;
}
