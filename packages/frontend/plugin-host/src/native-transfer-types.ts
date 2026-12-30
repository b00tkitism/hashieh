import { z } from 'zod';

import type { AccessSession } from './access-session';
import { PluginError } from './errors';
import { invoke } from './lifetime';

type Phase =
  | 'choosing'
  | 'checking'
  | 'reading'
  | 'review'
  | 'rendering'
  | 'saving'
  | 'importing'
  | 'complete';
type Progress = { phase: Phase; completed: number; total: number };
export type Warning =
  | 'visual-layout'
  | 'rasterized-pdf'
  | 'page-archive'
  | 'extension-records'
  | 'workspace-data-skipped';
export const transferOptions = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    onProgress: z
      .custom<(progress: Progress) => void>(fn => typeof fn === 'function')
      .optional(),
  })
  .strict();
export const exportOptions = transferOptions.extend({
  format: z.enum(['pdf', 'png', 'print', 'archive']),
});
export type TransferOptions = z.infer<typeof transferOptions>;
export type ExportOptions = z.infer<typeof exportOptions>;
export type Format = ExportOptions['format'];
export type TransferPlan = {
  files: number;
  warnings: Warning[];
  name: string;
};

export const invalidArchive = () =>
  new PluginError('invalid', 'Select a valid AFFiNE page archive');
export const largeTransfer = () =>
  new PluginError('limit', 'Choose a smaller page or archive');
export const unavailableTransfer = () =>
  new PluginError(
    'unavailable',
    'This page cannot be transferred in that format'
  );

export const maxBytes = 32 * 1024 * 1024;
export const maxEntry = 8 * 1024 * 1024;
export const maxFiles = 128;
export const maxNotes = 32;
export const maxBlocks = 4096;
export const maxDepth = 64;
export const blobId = /^[A-Za-z0-9_-]{43}=$/;

export function progress(
  session: AccessSession,
  { onProgress }: TransferOptions
) {
  return (phase: Phase, completed: number, total: number) => {
    session.validate();
    if (onProgress)
      invoke(
        () => onProgress({ phase, completed, total }),
        'Transfer progress failed'
      );
    session.validate();
  };
}
