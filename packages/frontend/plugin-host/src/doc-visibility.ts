import { scoped } from './access-control';
import { type AccessSession, denied, unavailable } from './access-session';

/** Intersect candidate IDs with the current member's active, readable notes.
 * Local filtering, including any known denials, still belongs to the caller.
 * A partial, unexpected or mismatched answer cannot stand in for access. */
export async function readableSubset(
  session: AccessSession,
  candidates: string[]
) {
  session.validate();
  const ids = [...new Set(candidates)];
  if (session.core.local || !ids.length) return new Set(ids);
  const account = session.account?.id;
  if (!account) throw denied();
  const result = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const only = ids.slice(i, i + 100);
    const page = scoped(
      session,
      await session.request(signal =>
        session.core.access.documentPage(
          account,
          { only, limit: only.length },
          signal
        )
      )
    );
    if (
      page.hasMore !== false ||
      !Array.isArray(page.ids) ||
      page.ids.length > only.length ||
      page.ids.some(
        (id, j) => !only.includes(id) || (j > 0 && id <= page.ids[j - 1])
      )
    )
      throw unavailable();
    for (const id of page.ids) result.add(id);
  }
  return result;
}
