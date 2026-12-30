import { DocFrontend } from '@affine/nbstore/frontend';
import { LiveData, OnEvent, Service } from '@toeverything/infra';
import { combineLatest } from 'rxjs';

import type { DesktopApiService } from '../desktop-api';
import { ApplicationStarted } from '../lifecycle';
import type { RemovedNotesService } from './service';

/**
 * This device does not store what was typed, for example because it is full.
 * It exists only in this page, so leaving asks first.
 */
@OnEvent(ApplicationStarted, e => e.start)
export class UnstoredNotesService extends Service {
  readonly unstored$ = new LiveData(false);

  constructor(
    private readonly removedNotes: RemovedNotesService,
    private readonly desktop?: DesktopApiService
  ) {
    super();
  }

  start() {
    const subscription = combineLatest([
      DocFrontend.unstored$,
      this.removedNotes.state$,
    ]).subscribe(([stores, removed]) => {
      // Then nothing is stored before the answer, and "Reload" is one.
      const asksAlready = removed === 'asking' || removed === 'reload';
      this.update(stores.size > 0 && !asksAlready);
    });
    this.disposables.push(() => {
      subscription.unsubscribe();
      this.update(false);
    });
  }

  private update(unstored: boolean) {
    if (unstored === this.unstored$.value) return;
    this.unstored$.next(unstored);
    if (unstored) window.addEventListener('beforeunload', this.warn);
    else window.removeEventListener('beforeunload', this.warn);
    // Closing a desktop window or quitting never raises `beforeunload`.
    this.desktop?.handler.ui.setUnsavedWork({ unstored }).catch(console.error);
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
}
