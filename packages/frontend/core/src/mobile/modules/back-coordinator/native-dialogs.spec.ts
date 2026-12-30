import { Framework } from '@toeverything/infra';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileBackCoordinator } from './back-coordinator';
import { observeNativeDialogs } from './native-dialogs';

describe('native mobile dialog back layers', () => {
  let environment: Window;
  let coordinator: MobileBackCoordinator;
  let dispose: () => void;

  beforeEach(() => {
    environment = new Window();
    for (const [name, value] of Object.entries({
      document: environment.document,
      Element: environment.Element,
      HTMLDialogElement: environment.HTMLDialogElement,
      MutationObserver: environment.MutationObserver,
      Event: environment.Event,
    }))
      vi.stubGlobal(name, value);
    const framework = new Framework();
    framework.service(MobileBackCoordinator);
    coordinator = framework.provider().get(MobileBackCoordinator);
    dispose = observeNativeDialogs(options =>
      coordinator.registerVisual(options)
    );
  });

  afterEach(async () => {
    dispose();
    await environment.happyDOM.abort();
    vi.unstubAllGlobals();
  });

  const settle = () => environment.happyDOM.waitUntilComplete();
  const open = async () => {
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.showModal();
    await settle();
    return dialog;
  };

  it('closes the native review before its chat and never navigates the document', async () => {
    const navigate = vi.fn();
    coordinator.setDestination({ kind: 'doc', back: navigate });
    const chat = await open();
    const review = await open();
    expect(coordinator.beginInteractive()).toBe(false);
    expect(coordinator.request('system-back')).toBe(true);
    await settle();
    expect(review.open).toBe(false);
    expect(chat.open).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    coordinator.request('system-back');
    await settle();
    expect(chat.open).toBe(false);
    expect(coordinator.hasVisualLayer$.value).toBe(false);
  });

  it('honors cancellation prevention without falling through to navigation', async () => {
    const dialog = await open();
    const prevent = (event: Event) => event.preventDefault();
    dialog.addEventListener('cancel', prevent);
    expect(coordinator.request('system-back')).toBe(true);
    await settle();
    expect(dialog.open).toBe(true);
    dialog.removeEventListener('cancel', prevent);
    coordinator.request('system-back');
    await settle();
    expect(dialog.open).toBe(false);
  });

  it('uses reopen order rather than the DOM order for the top visual layer', async () => {
    const first = await open();
    const second = await open();
    first.close();
    first.showModal();
    await settle();
    coordinator.request('system-back');
    await settle();
    expect(first.open).toBe(false);
    expect(second.open).toBe(true);
  });

  it('releases removed dialogs and observers without touching their data', async () => {
    const dialog = await open();
    dialog.remove();
    await settle();
    expect(coordinator.hasVisualLayer$.value).toBe(false);
    const next = await open();
    dispose();
    expect(coordinator.hasVisualLayer$.value).toBe(false);
    expect(next.open).toBe(true);
    next.close();
    next.showModal();
    await settle();
    expect(coordinator.hasVisualLayer$.value).toBe(false);
  });
});
