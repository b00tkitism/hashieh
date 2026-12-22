import type { DraftRecoverySummary } from '@affine/core/modules/ai-button/services/ai-draft-recovery';

import type { DocDisplayConfig, LibrarySource } from '../ai-chat-chips/type';
import {
  checkSources,
  sourceKey,
  SourcesUncheckedError,
} from './message-sources';

/** What this workspace knows about a source, whatever a recovery file says. */
export type DescribeSource = (source: LibrarySource) => {
  name?: string;
  state: 'available' | 'unavailable' | 'unchecked';
};

/** Looks up every document, tag and collection that the review will list. */
export async function describeSources(
  summaries: readonly DraftRecoverySummary[],
  config: () => DocDisplayConfig,
  signal: AbortSignal
): Promise<DescribeSource> {
  const sources = new Map<string, LibrarySource>();
  for (const { docs = [], sources: selected = [] } of summaries) {
    for (const { kind, id } of selected)
      if (kind !== 'file' && id)
        sources.set(sourceKey({ kind, id }), { kind, id });
    for (const id of docs)
      sources.set(sourceKey({ kind: 'doc', id }), { kind: 'doc', id });
  }
  const answers = new Map<string, boolean>();
  await checkSources([...sources.values()], {
    config,
    signal,
    observer: {
      answer: (source, available) => answers.set(sourceKey(source), available),
      end: () => {},
    },
  }).catch(error => {
    if (!(error instanceof SourcesUncheckedError)) throw error;
  });
  return source => {
    const found = config().findSource(source);
    const answer = found === 'missing' ? false : answers.get(sourceKey(source));
    // The title of a document that cannot be read is not shown.
    const isKnown = typeof found === 'object' && answer !== false;
    return {
      name: isKnown ? found.name : undefined,
      state:
        answer === undefined
          ? 'unchecked'
          : answer
            ? 'available'
            : 'unavailable',
    };
  };
}
