import {
  attachmentField,
  contentType,
  fileLimit,
  fileReply,
  fileRequest,
  type FileResult,
  fileResult,
  type FileTask,
  maxFileSize,
} from '@affine/realtime/record-files';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import type { recordEnrollment } from './record-enrollment';
import { localRecordFile } from './record-files-local';
import type { WorkspaceInfo } from './workspace';

const target = z
  .object({ type: recordKey, id: recordId, field: recordKey })
  .strict();
const stored = target.extend({ file: recordId });
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();

function encode(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

function decode(bytes: string) {
  const text = atob(bytes);
  if (!text.length || text.length > maxFileSize || btoa(text) !== bytes)
    throw unavailable();
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

export function recordFiles(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>
) {
  async function request(
    ws: WorkspaceInfo,
    ref: z.infer<typeof target>,
    action: FileTask['action'],
    input: z.input<typeof options>,
    payload: Blob | string,
    expected?: string
  ) {
    const { signal } = parse(options, input);
    const { type, id, field } = ref;
    const spec = definition(type);
    if (!attachmentField(spec, field))
      throw new PluginError('invalid', 'Select an attachment field');
    const session = openAccess(
      access,
      ws,
      action === 'stage'
        ? ['records.read', 'records.write', 'records.files.write']
        : action === 'export'
          ? ['records.read', 'records.export', 'records.files.read']
          : ['records.read', 'records.files.read'],
      signal,
      true
    );
    try {
      let task: FileTask;
      if (action === 'stage') {
        if (typeof payload === 'string')
          throw new PluginError('invalid', 'Expected an attachment');
        const mime = parse(
          contentType,
          payload?.type || 'application/octet-stream'
        );
        const max = session.core.local ? fileLimit : maxFileSize;
        let file: Blob;
        try {
          file = Blob.prototype.slice.call(payload, 0, max + 1);
        } catch {
          throw new PluginError('invalid', 'Expected an attachment');
        }
        if (!file.size)
          throw new PluginError('invalid', 'Expected a non-empty attachment');
        if (file.size > max)
          throw new PluginError('limit', 'Choose a smaller attachment');
        const bytes = await abortable(session.signal, readBlob(file));
        session.validate();
        task = {
          action,
          id,
          field,
          mime,
          bytes: encode(new Uint8Array(bytes)),
        };
      } else {
        task = { action, id, field, file: parse(recordId, payload) };
      }
      let result: FileResult;
      let receiptOnly = false;
      if (session.core.local) {
        const checked = fileResult.safeParse(
          await localRecordFile(
            data,
            session,
            access.host.dataAccount,
            spec,
            task
          )
        );
        if (!checked.success) throw unavailable();
        result = checked.data;
      } else {
        const connected = await enrollment.connect(session, spec);
        if (
          expected !== undefined &&
          !expected.endsWith(connected.authority.policyVersion + '.')
        )
          throw denied();
        const input = parse(fileRequest, {
          ...connected,
          type,
          version: spec.version,
          task,
        });
        const reply = await session.request(pending =>
          session.core.access.recordFile(input, pending, () => {
            receiptOnly = true;
          })
        );
        const checked = fileReply.safeParse(reply);
        if (!checked.success) throw unavailable();
        const response = checked.data;
        enrollment.verify(session, input, response);
        if (
          response.authority.leaseId !== input.authority.leaseId ||
          response.authority.enrollmentId !== input.authority.enrollmentId ||
          response.authority.policyVersion !== input.authority.policyVersion ||
          response.type !== type ||
          response.version !== spec.version
        )
          throw denied();
        result = response.result;
      }
      session.validate();
      // Staging checks row existence and tombstones. Only an opaque success
      // receipt can outlive that check.
      if (receiptOnly && result.status !== 'staged')
        throw new PluginError('stale', 'Check record access again');
      if (result.status === 'error')
        throw new PluginError(result.code, 'Record file operation failed');
      if (task.action === 'stage') {
        if (result.status !== 'staged') throw unavailable();
        return result.file;
      }
      if (result.status !== 'file' || result.file !== task.file)
        throw unavailable();
      const file = new Blob([decode(result.bytes)], { type: result.mime });
      session.validate();
      return file;
    } finally {
      session.dispose();
    }
  }
  async function read(
    ws: WorkspaceInfo,
    ref: z.input<typeof stored>,
    input: z.input<typeof options>,
    action: 'read' | 'export'
  ) {
    const parsed = parse(stored, ref);
    const result = await request(ws, parsed, action, input, parsed.file);
    if (typeof result === 'string') throw unavailable();
    return result;
  }
  return {
    async stageImport(
      ws: WorkspaceInfo,
      ref: z.input<typeof target>,
      blob: Blob,
      signal: AbortSignal,
      expected: string
    ) {
      const file = await request(ws, ref, 'stage', { signal }, blob, expected);
      if (typeof file !== 'string') throw unavailable();
      return file;
    },
    api: {
      async stageAttachment(
        ws: WorkspaceInfo,
        ref: z.input<typeof target>,
        blob: Blob,
        input: z.input<typeof options> = {}
      ) {
        const result = await request(
          ws,
          parse(target, ref),
          'stage',
          input,
          blob
        );
        if (typeof result !== 'string') throw unavailable();
        return result;
      },
      async readAttachment(
        ws: WorkspaceInfo,
        ref: z.input<typeof stored>,
        input: z.input<typeof options> = {}
      ) {
        return read(ws, ref, input, 'read');
      },
    },
    exportFile: (
      ws: WorkspaceInfo,
      ref: z.input<typeof stored>,
      input: z.input<typeof options>
    ) => read(ws, ref, input, 'export'),
  };
}
