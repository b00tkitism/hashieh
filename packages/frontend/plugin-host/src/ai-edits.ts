import {
  type AIChange,
  type AIDocumentPreview,
  editError,
  prepareDocument,
  type WrittenDocument,
} from './ai-document';
import { AIError, type AIErrorCode } from './ai-error';
import {
  type AIReviewPlan,
  parsePlan,
  type PlanLimits,
  planLimits,
} from './ai-plan';
import { copyAIJson } from './ai-schema';
import type { DataContext } from './doc-handle';
import { Lifetime } from './lifetime';
import type { WorkspaceBinding } from './workspace';

export type AIDocumentStatus =
  | 'applied'
  /** Nothing was written, because of another document or the user's answer. */
  | 'unchanged'
  | 'stale'
  | 'denied'
  | 'failed';
export type AIDocumentResult = { docId: string; status: AIDocumentStatus };

export type AIEditPreview = {
  summary: string;
  /** The only document of the plan, or else see `documents`. */
  document?: AIDocumentPreview['document'];
  changes?: AIChange[];
  diagram?: AIDocumentPreview['diagram'];
  documents?: AIDocumentPreview[];
  details?: { label: string; value: string }[];
};

/** Takes back what was applied in all documents, or in none. */
export type AIUndo = {
  canUndo(): boolean;
  undo(): Promise<void>;
};
export type AIAppliedEdit = AIUndo & {
  results: AIDocumentResult[];
  /** What stopped it, if some of it is written and could not be taken back. */
  error?: AIError;
  /** Resolves once this device has stored everything. */
  saved: Promise<void>;
};
export type AIPreparedEdit = {
  preview: AIEditPreview;
  docIds: string[];
  /** `isQuick` skips what only an edit of a document can change. */
  check(isQuick?: boolean): void;
  validate(signal: AbortSignal): Promise<void>;
  apply(): AIAppliedEdit;
  dispose(): void;
};
export type AIEditAdapter = (
  target: { docId: string },
  output: unknown,
  signal: AbortSignal,
  context?: DataContext
) => Promise<AIPreparedEdit>;

/** An error of one document, by which the caller can name that document. */
const places = new WeakMap<AIError, string>();
export const documentOf = (error: unknown) =>
  error instanceof AIError ? places.get(error) : undefined;

const statuses: Partial<Record<AIErrorCode, AIDocumentStatus>> = {
  conflict: 'stale',
  permission_denied: 'denied',
};
export const documentStatus = (error: unknown): AIDocumentStatus =>
  (error instanceof AIError && statuses[error.code]) || 'failed';

/** How the documents of a plan ended after an error before any write. */
export function refusedResults(
  docIds: readonly string[],
  error: unknown
): AIDocumentResult[] {
  const place = documentOf(error);
  return docIds.map(docId => ({
    docId,
    status: docId === place ? documentStatus(error) : 'unchanged',
  }));
}

function named<T>(docId: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw nameError(docId, error);
  }
}
function nameError(docId: string, error: unknown) {
  if (error instanceof AIError && !places.has(error)) {
    places.set(error, docId);
  }
  return error;
}

const undoLimit = 10_000;

async function undoAll(written: WrittenDocument[]) {
  const signal = AbortSignal.timeout(undoLimit);
  const opened: Awaited<ReturnType<WrittenDocument['openUndo']>>[] = [];
  try {
    for (const document of written) {
      opened.push(await document.openUndo(signal));
    }
    // From here on nothing waits, so what is true for all stays true.
    if (!opened.every(({ canUndo }) => canUndo())) {
      throw new AIError('conflict');
    }
    opened.toReversed().forEach(({ undo }) => undo());
    await Promise.all(written.map(({ saved }) => saved()));
  } catch (error) {
    throw editError(error);
  } finally {
    opened.forEach(document => document.dispose());
  }
}

/** Checks a plan, and writes it once the user has agreed. */
export async function prepareEdit(
  context: DataContext,
  plan: AIReviewPlan,
  limits: PlanLimits,
  signal: AbortSignal
): Promise<AIPreparedEdit> {
  const documents: Awaited<ReturnType<typeof prepareDocument>>[] = [];
  let isWritten = false;
  const dispose = () => documents.forEach(document => document.dispose());
  const check = (isQuick?: boolean) => {
    if (isWritten) {
      throw new AIError('conflict');
    }
    for (const document of documents) {
      named(document.docId, () => document.check(isQuick));
    }
  };
  try {
    for (const { docId, operations } of plan.documents) {
      try {
        documents.push(
          await prepareDocument(context, docId, operations, signal)
        );
      } catch (error) {
        throw nameError(docId, error);
      }
    }
    const previews = documents.map(({ preview }) => preview);
    const preview: AIEditPreview = {
      ...(previews.length === 1 ? previews[0] : { documents: previews }),
      summary: plan.summary,
      ...(plan.details && { details: plan.details }),
    };
    copyAIJson(preview, limits.previewBytes, 32);
    // The first ones could change while the others loaded.
    check();
    return {
      preview,
      docIds: documents.map(({ docId }) => docId),
      check,
      async validate(signal) {
        await Promise.all(
          documents.map(async document => {
            try {
              await document.validate(signal);
            } catch (error) {
              throw nameError(document.docId, error);
            }
          })
        );
      },
      apply() {
        check();
        isWritten = true;
        let written: WrittenDocument[] = [];
        const results: AIDocumentResult[] = documents.map(({ docId }) => ({
          docId,
          status: 'unchanged',
        }));
        let problem: AIError | undefined;
        // Everything was checked. What can still go wrong is that operations
        // get in the way of each other. Then none of the documents may change.
        for (const [index, document] of documents.entries()) {
          try {
            written.push(document.write());
            results[index].status = 'applied';
          } catch (error) {
            problem = nameError(
              document.docId,
              error instanceof AIError
                ? error
                : new AIError('tool_failed', undefined, { cause: error })
            ) as AIError;
            results[index].status = documentStatus(problem);
            break;
          }
        }
        if (problem) {
          written = written.filter((document, index) => {
            try {
              document.revert();
              results[index].status = 'unchanged';
              return false;
            } catch {
              return true;
            }
          });
          if (!written.length) {
            throw problem;
          }
        }
        const saved = Promise.all(written.map(({ saved }) => saved())).then(
          () => {}
        );
        saved.catch(() => {});
        let undoing: Promise<void> | undefined;
        let isUndone = false;
        return {
          results,
          ...(problem && { error: problem }),
          saved,
          canUndo: () =>
            !isUndone && !undoing && written.every(item => item.canUndo()),
          undo() {
            undoing ??= (isUndone ? Promise.resolve() : undoAll(written))
              .then(() => {
                isUndone = true;
              })
              .finally(() => {
                undoing = undefined;
              });
            return undoing;
          },
        };
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** For the tools of a chat. `origin` names the writer in transactions. */
export function prepareAIEdit(
  binding: WorkspaceBinding,
  origin: string
): AIEditAdapter {
  const lifetime = new Lifetime();
  const own: DataContext = {
    binding,
    id: origin,
    lifetime,
    check: () => lifetime.assertActive(),
    writer: true,
    mayWrite: () => true,
    authorizations: new WeakMap(),
    writers: new WeakMap(),
    files: new WeakMap(),
  };
  return async ({ docId }, output, signal, context) =>
    prepareEdit(
      context ?? own,
      parsePlan(output, planLimits.chat, docId),
      planLimits.chat,
      signal
    );
}
