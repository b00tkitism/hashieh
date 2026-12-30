import type { References } from './block-types';
import { attachmentInfo, type Of } from './canvas-schema';
import { PluginError } from './errors';

// Both an open whiteboard and doc.canvas verify this exact handle before
// looking up files. A block which merely names a key is not proof of bytes.
const approved = new WeakMap<object, References['file']>();
export function bindCanvasFiles(handle: object, file: References['file']) {
  approved.set(handle, file);
}
export function attachmentProps(handle: object, input: Of<'attachment'>) {
  const { sourceId, name, caption } = input;
  const file = approved.get(handle)?.(sourceId);
  if (!file)
    throw new PluginError(
      'not_found',
      'Use a file stored or read in this workspace'
    );
  const size = file.size ?? 0;
  const type = file.mime || 'application/octet-stream';
  if (
    !attachmentInfo.safeParse({
      sourceId,
      name,
      size,
      mime: type,
      caption,
    }).success
  )
    throw new PluginError('invalid', 'Unsupported file metadata');
  if (
    (input.size !== undefined && input.size !== size) ||
    (input.mime !== undefined && input.mime !== type)
  )
    throw new PluginError('invalid', 'The file determines its size and type');
  return {
    sourceId,
    name,
    size,
    type,
    ...(caption !== undefined && { caption }),
  };
}
