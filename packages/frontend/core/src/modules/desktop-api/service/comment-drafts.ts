import { combineLatest, type Observable } from 'rxjs';

/** One renderer can hold multiple documents and panes. Report only changes
 * between no drafts and at least one, without sending draft content. */
export class CommentDrafts {
  private count = 0;

  constructor(private readonly report: (pending: boolean) => void) {}

  get pending() {
    return this.count > 0;
  }

  track(
    comment: Observable<unknown>,
    reply: Observable<unknown>,
    editing: Observable<unknown>
  ) {
    let holding = false;
    const update = (pending: boolean) => {
      if (holding === pending) return;
      holding = pending;
      const before = this.pending;
      this.count += pending ? 1 : -1;
      if (this.pending !== before) this.report(this.pending);
    };
    const sub = combineLatest([comment, reply, editing]).subscribe(drafts =>
      update(drafts.some(Boolean))
    );
    return () => {
      sub.unsubscribe();
      update(false);
    };
  }
}
