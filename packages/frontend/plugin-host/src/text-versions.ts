import type * as Y from 'yjs';

import {
  type AccessContext,
  type AccessSession,
  revisionScope,
} from './access-session';

/** Short, bounded edit tickets for individual rich texts. Observe their first
 * change, even a change and reversal. Keep no snapshots or document handles. */
export function textVersions(context: AccessContext) {
  const versions = new WeakMap<Y.Text, string>();
  const pending = new Map<string, WeakRef<Y.Text>>();
  const drop = (id: string) => {
    const text = pending.get(id)?.deref();
    if (text) {
      text.unobserve(changed);
      versions.delete(text);
    }
    pending.delete(id);
  };
  function changed(event: Y.YTextEvent) {
    const id = versions.get(event.target);
    if (id) drop(id);
  }
  const scope = revisionScope(context, 'notes.read', () => {
    for (const id of pending.keys()) drop(id);
  });
  return (session: AccessSession, text: Y.Text) => {
    const owner = scope(session);
    let version = versions.get(text);
    if (version) pending.delete(version);
    else {
      if (pending.size >= 128) {
        const first = pending.keys().next().value;
        if (first) drop(first);
      }
      version = crypto.randomUUID();
      versions.set(text, version);
      text.observe(changed);
    }
    pending.set(version, new WeakRef(text));
    return owner + version;
  };
}
