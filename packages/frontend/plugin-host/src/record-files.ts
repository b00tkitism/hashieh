import {
  attachmentField,
  contentType,
  fileLimit,
  fileReply,
  fileRequest,
  type FileResult,
  fileResult,
  type FileTask,
  fileTransferMs,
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
import { abortable, invoke } from './lifetime';
import type { recordEnrollment } from './record-enrollment';
import { downloadFile, uploadFile } from './record-file-transfer';
import { localRecordFile } from './record-files-local';
import type { WorkspaceInfo } from './workspace';

const target = z
  .object({ type: recordKey, id: recordId, field: recordKey })
  .strict();
const stored = target.extend({ file: recordId });
const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    onProgress: z
      .custom<(progress: { completed: number; total: number }) => void>(
        fn => typeof fn === 'function'
      )
      .optional(),
  })
  .strict();

export function recordFiles(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>
) {
  async function request(
    ws: WorkspaceInfo,
    ref: z.infer<typeof target>,
    action: 'stage' | 'read' | 'export',
    input: z.input<typeof options>,
    payload: Blob | string,
    expected?: string
  ) {
    const { signal: external, onProgress } = parse(options, input);
    external?.throwIfAborted();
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
      undefined,
      true
    );
    // Keep the original account and grant pinned for best-effort cancellation.
    // Only that cleanup may outlive the caller's signal.
    const signal = external
      ? AbortSignal.any([external, session.signal])
      : session.signal;
    let owner: string | undefined;
    function validate() {
      session.validate();
      signal.throwIfAborted();
    }
    function progress(completed: number, total: number) {
      validate();
      if (onProgress)
        invoke(
          () => onProgress({ completed, total }),
          'Attachment progress failed'
        );
    }
    async function send(task: FileTask) {
      let result: FileResult;
      let receiptOnly = false;
      const cancelling = task.action === 'cancel';
      const lifetime = cancelling ? session.signal : signal;
      session.validate();
      lifetime.throwIfAborted();
      if (session.core.local) {
        if (
          task.action !== 'stage' &&
          task.action !== 'read' &&
          task.action !== 'export'
        )
          throw unavailable();
        const checked = fileResult.safeParse(
          await localRecordFile(
            data,
            { ...session, signal, validate },
            access.host.dataAccount,
            spec,
            task
          )
        );
        if (!checked.success) throw unavailable();
        result = checked.data;
      } else {
        const connected = await abortable(
          lifetime,
          enrollment.connect(session, spec)
        );
        session.validate();
        lifetime.throwIfAborted();
        const { policyVersion, enrollmentId } = connected.authority;
        const identity = enrollmentId + '.' + policyVersion;
        if (
          (owner !== undefined && owner !== identity) ||
          (expected !== undefined && !expected.endsWith(policyVersion + '.'))
        )
          throw denied();
        owner = identity;
        const input = parse(fileRequest, {
          ...connected,
          type,
          version: spec.version,
          task,
        });
        const reply = await session.request(
          pending =>
            session.core.access.recordFile(
              input,
              AbortSignal.any([pending, lifetime]),
              () => {
                receiptOnly = true;
              }
            ),
          cancelling ? 3000 : fileTransferMs
        );
        const checked = fileReply.safeParse(reply);
        if (!checked.success) throw unavailable();
        const response = checked.data;
        enrollment.verify(session, input, response);
        if (
          response.authority.leaseId !== input.authority.leaseId ||
          response.authority.enrollmentId !== enrollmentId ||
          response.authority.policyVersion !== policyVersion ||
          response.type !== type ||
          response.version !== spec.version
        )
          throw denied();
        result = response.result;
      }
      session.validate();
      // Only an opaque success receipt may survive a change notice.
      if (receiptOnly && result.status !== 'staged')
        throw new PluginError('stale', 'Check record access again');
      if (result.status === 'error')
        throw new PluginError(result.code, 'Record file operation failed');
      return result;
    }
    try {
      const transfer = { signal, send, progress };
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
        return await uploadFile(transfer, { id, field }, mime, file);
      }
      const file = await downloadFile(transfer, {
        action,
        id,
        field,
        file: parse(recordId, payload),
      });
      validate();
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
