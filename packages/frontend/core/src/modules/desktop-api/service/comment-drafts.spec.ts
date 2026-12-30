import { BehaviorSubject } from 'rxjs';
import { expect, test } from 'vitest';

import { CommentDrafts } from './comment-drafts';

test('in-memory comments, edits and replies hold a renderer until every draft is gone', () => {
  const changes: boolean[] = [];
  const drafts = new CommentDrafts(value => changes.push(value));
  const field = () => new BehaviorSubject<unknown>(null);
  const a = field(),
    b = field(),
    c = field(),
    other = field();
  const off = drafts.track(a, b, c);
  const stop = drafts.track(field(), other, field());
  for (const entry of [a, b, c]) {
    entry.next({});
    expect(drafts.pending).toBe(true);
    entry.next(null);
    expect(drafts.pending).toBe(false);
  }
  a.next({});
  b.next({});
  a.next(null);
  other.next({});
  off();
  off();
  expect(drafts.pending).toBe(true);
  stop();
  expect(drafts.pending).toBe(false);
  other.next({});
  b.next({});
  expect(changes).toEqual([true, false, true, false, true, false, true, false]);
});
