import * as Y from 'yjs';
import { z } from 'zod';

import { AIError } from './ai';
import {
  type AICanvasPreview,
  canvasConnector,
  canvasShape,
  prepareAICanvas,
} from './ai-canvas';
import { type AIJson, copyAIJson } from './ai-schema';
import type { AIToolIdentity } from './ai-tools';
import type { Disposable } from './lifetime';
import type { WorkspaceBinding } from './workspace';

const textEdit = z
  .object({
    type: z.literal('text.replace'),
    blockId: z.string().min(1).max(256),
    start: z.number().int().min(0),
    expected: z.string().max(16_384),
    replacement: z.string().max(16_384),
  })
  .strict();
const planSchema = z
  .object({
    summary: z.string().min(1).max(400),
    operations: z
      .array(
        z.discriminatedUnion('type', [textEdit, canvasShape, canvasConnector])
      )
      .min(1)
      .max(32),
  })
  .strict();

export type AIEditPlan = z.infer<typeof planSchema>;
export type AIEditPreview = {
  document: { id: string; title: string };
  summary: string;
  changes: { target: string; before: AIJson; after: AIJson }[];
  diagram?: AICanvasPreview;
};
export type AIPreparedEdit = Disposable & {
  preview: AIEditPreview;
  check(): void;
  validate(signal: AbortSignal): Promise<void>;
  apply(): void;
};
export type AIEditAdapter = (
  identity: AIToolIdentity,
  output: AIJson,
  signal: AbortSignal
) => Promise<AIPreparedEdit>;

function boundary(value: string, index: number) {
  return !(
    /[\uD800-\uDBFF]/.test(value[index - 1]) &&
    /[\uDC00-\uDFFF]/.test(value[index])
  );
}

export function prepareAIEdit(
  binding: WorkspaceBinding,
  origin: string
): AIEditAdapter {
  return async (identity, output, signal) => {
    const parsed = planSchema.safeParse(copyAIJson(output, 65_536));
    if (!parsed.success) throw new AIError('invalid_request');
    const plan = parsed.data;
    const workspace = binding.require();
    const document = workspace.docCollection.docs.get(identity.docId);
    const editor = document && binding.editor?.(document.spaceDoc);
    const view = binding.view?.()?.host;
    if (!document?.loaded || !editor || !view || view.store !== editor.store) {
      throw new AIError('unavailable');
    }
    const doc = document.spaceDoc;
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    const version = binding.workspaceRevision;
    let disposed = false;
    let changed = false;
    let writable: (() => boolean) | undefined;
    let canvas: ReturnType<typeof prepareAICanvas>;
    const modified = () => {
      changed = true;
    };
    doc.on('update', modified);
    const dispose = () => {
      disposed = true;
      doc.off('update', modified);
    };
    const check = () => {
      if (
        disposed ||
        changed ||
        binding.workspace !== workspace ||
        binding.workspaceRevision !== version ||
        binding.activeDocId !== identity.docId ||
        workspace.id !== identity.workspaceId ||
        !binding.hasDocument(identity.docId) ||
        workspace.docCollection.docs.get(identity.docId) !== document ||
        binding.editor?.(doc)?.store !== editor.store ||
        binding.view?.()?.host !== view ||
        !view.isConnected
      ) {
        throw new AIError('conflict');
      }
      if (
        workspace.openOptions?.isSharedMode ||
        binding.readOnly ||
        editor.store.readonly ||
        !writable?.()
      ) {
        throw new AIError('permission_denied');
      }
      canvas?.check();
    };
    const validate = async (abort: AbortSignal) => {
      abort.throwIfAborted();
      if (!binding.docPermission) throw new AIError('permission_denied');
      writable = await binding.docPermission(workspace, identity.docId);
      abort.throwIfAborted();
      check();
    };
    try {
      await validate(signal);
      canvas = prepareAICanvas(
        binding,
        view,
        plan.operations.filter(operation => operation.type !== 'text.replace')
      );
      const prepared = new Map<
        string,
        {
          content: Y.Text;
          before: string;
          after: string;
          edits: z.infer<typeof textEdit>[];
        }
      >();
      for (const operation of plan.operations) {
        if (operation.type !== 'text.replace') continue;
        if (
          !operation.expected.isWellFormed() ||
          !operation.replacement.isWellFormed()
        ) {
          throw new AIError('invalid_request');
        }
        const block = blocks.get(operation.blockId);
        const content = block?.get('prop:text');
        if (
          !(content instanceof Y.Text) ||
          !['affine:paragraph', 'affine:list', 'affine:code'].includes(
            String(block?.get('sys:flavour'))
          )
        ) {
          throw new AIError('invalid_request');
        }
        if (content.length > 60_000) throw new AIError('limit_exceeded');
        if (
          content
            .toDelta()
            .some(
              (part: { insert?: unknown }) => typeof part.insert !== 'string'
            )
        ) {
          throw new AIError('invalid_request');
        }
        const visited = new Set<string>();
        let current: string | undefined = operation.blockId;
        while (current) {
          if (visited.has(current) || visited.size >= 256)
            throw new AIError('invalid_request');
          visited.add(current);
          const model = editor.store.getBlock(current)?.model;
          if (
            blocks.get(current)?.get('prop:locked') === true ||
            (model &&
              'isLocked' in model &&
              typeof model.isLocked === 'function' &&
              model.isLocked())
          ) {
            throw new AIError('permission_denied');
          }
          current = editor.store.getParent(current)?.id;
        }
        const before = content.toString();
        const end = operation.start + operation.expected.length;
        if (
          !Number.isSafeInteger(end) ||
          end > before.length ||
          before.slice(operation.start, end) !== operation.expected ||
          !boundary(before, operation.start) ||
          !boundary(before, end) ||
          operation.expected === operation.replacement
        ) {
          throw new AIError('conflict');
        }
        const target = prepared.get(operation.blockId) ?? {
          content,
          before,
          after: before,
          edits: [],
        };
        target.edits.push(operation);
        prepared.set(operation.blockId, target);
      }
      const changes: AIEditPreview['changes'] = [...(canvas?.changes ?? [])];
      for (const [blockId, target] of prepared) {
        target.edits.sort((left, right) => right.start - left.start);
        let nextStart = Infinity;
        for (const edit of target.edits) {
          if (
            edit.start + edit.expected.length > nextStart ||
            edit.start === nextStart
          ) {
            throw new AIError('invalid_request');
          }
          nextStart = edit.start;
          target.after =
            target.after.slice(0, edit.start) +
            edit.replacement +
            target.after.slice(edit.start + edit.expected.length);
        }
        changes.push({
          target: blockId,
          before: target.before,
          after: target.after,
        });
      }
      const preview = {
        document: {
          id: identity.docId,
          title:
            workspace.docCollection.meta
              ?.getDocMeta(identity.docId)
              ?.title?.slice(0, 400) ?? identity.docId,
        },
        summary: plan.summary,
        changes,
        ...(canvas ? { diagram: canvas.preview } : {}),
      };
      copyAIJson(preview, 60_000);
      check();
      return {
        preview,
        check,
        validate,
        dispose,
        apply() {
          check();
          for (const [blockId, target] of prepared) {
            if (
              blocks.get(blockId)?.get('prop:text') !== target.content ||
              target.content.toString() !== target.before
            ) {
              throw new AIError('conflict');
            }
          }
          binding.transact(doc, origin, () => {
            for (const target of prepared.values()) {
              for (const edit of target.edits) {
                target.content.delete(edit.start, edit.expected.length);
                target.content.insert(edit.start, edit.replacement, {});
              }
            }
            canvas?.commit();
          });
        },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  };
}
