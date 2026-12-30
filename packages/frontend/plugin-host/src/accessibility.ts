import type { AccessContext } from './access-session';
import { enabled, keyboardGroups, plainLine } from './accessibility-keyboard';
import { parse, PluginError } from './errors';
import { giveFocusBack, rememberItem } from './give-focus';
import { announceScoped, topDialog } from './toasts';
import { mobileSheets, ownsPanel } from './ui';

/** Short-lived UI state only. It never gives the caller the active element,
 * its text, input value, cursor or surrounding document. */
export function accessibilityUI(
  { host, entry }: AccessContext,
  checkInteractive: () => void
) {
  const { lifetime, manifest } = entry;
  const { binding } = host;
  const check = () => {
    lifetime.assertActive();
    checkInteractive();
  };
  const { keyboardGroup, owned } = keyboardGroups(lifetime, check);
  const recent: number[] = [];
  let bookmarks = 0;

  // A page switch cancels even if the user switches right back. Full page
  // navigation, history traversal and unrelated modal dialogs are boundaries too.
  function scope(
    kind: string,
    close: () => void,
    allowSheet?: (sheet: Element) => boolean
  ) {
    const { workspace, session } = binding;
    const owner = host.dataAccount;
    const url = window.location.href;
    const dialog = topDialog();
    let closed = false;
    let account: (() => void) | undefined;
    let route: (() => void) | undefined;
    const workbench =
      workspace && !workspace.openOptions?.isSharedMode && !host.views?.openNote
        ? binding.workbench
        : undefined;
    let view: ReturnType<NonNullable<typeof workbench>> | undefined;
    const released = lifetime.add(() => {
      closed = true;
      ended();
      account?.();
      route?.();
      session.removeEventListener('abort', cancel);
      window.removeEventListener('pagehide', cancel);
      window.removeEventListener('popstate', cancel);
      window.removeEventListener('hashchange', cancel);
      dialog?.removeEventListener('close', cancel);
      close();
    }, 'accessibility.' + kind);
    const cancel = released.dispose;
    const ended = binding.activeChanged.subscribe(cancel);
    session.addEventListener('abort', cancel, { once: true });
    window.addEventListener('pagehide', cancel);
    window.addEventListener('popstate', cancel);
    window.addEventListener('hashchange', cancel);
    dialog?.addEventListener('close', cancel, { once: true });
    try {
      account =
        workspace &&
        binding.organisation?.(workspace)?.access.watchAccount(cancel);
      // A detached account can synchronously close during subscription.
      if (closed) account?.();
      else if (workbench) {
        view = workbench();
        route = view.watch(cancel);
        if (closed) route();
      }
    } catch (error) {
      cancel();
      throw error;
    }
    function current() {
      try {
        check();
        if (view) {
          if (binding.workbench !== workbench) return false;
          view.check();
        }
      } catch {
        return false;
      }
      const focused = document.activeElement?.closest(
        'dialog,[role=dialog],[role=alertdialog]'
      );
      return (
        !closed &&
        (!focused || focused === dialog) &&
        !session.aborted &&
        !lifetime.disposed &&
        host.dataAccount === owner &&
        binding.workspace === workspace &&
        window.location.href === url &&
        document.visibilityState !== 'hidden' &&
        (!dialog ||
          (dialog.isConnected &&
            (ownsPanel(dialog, lifetime) ||
              (mobileSheets.has(dialog) && !!allowSheet?.(dialog))))) &&
        dialog === topDialog()
      );
    }
    return { current, dialog, released: cancel };
  }

  function announce(
    message: string,
    priority: 'polite' | 'assertive' = 'polite'
  ) {
    check();
    const text = parse(plainLine.max(512), message);
    if (priority !== 'polite' && priority !== 'assertive')
      throw new PluginError('invalid', 'Unknown announcement priority');
    const now = performance.now();
    while (recent.length && recent[0] <= now - 5000) recent.shift();
    if (recent.length >= 6)
      throw new PluginError('limit', 'Too many announcements');
    let withdraw: (() => void) | undefined;
    const page = scope('announcement', () => withdraw?.());
    try {
      if (!page.current())
        throw new PluginError(
          'unavailable',
          'Another dialog or page is active'
        );
      const name = manifest.name.trim() || manifest.id;
      withdraw = announceScoped(priority, name + ' · ' + text, page);
      recent.push(now);
      return { dispose: page.released };
    } catch (error) {
      page.released();
      throw error;
    }
  }

  function rememberFocus() {
    check();
    if (bookmarks >= 16)
      throw new PluginError('limit', 'Too many focus bookmarks');
    const active = document.activeElement;
    let target =
      active instanceof HTMLElement && active !== document.body
        ? active
        : undefined;
    let sameItem = target && rememberItem(target);
    let toolbar = target?.closest('[role=toolbar]');
    let timer: ReturnType<typeof setTimeout>;
    bookmarks++;
    // The mobile sheet is shared. Only a live keyboard group of this
    // extension can be a return point there, never a host decision control.
    const page = scope(
      'bookmark',
      () => {
        bookmarks--;
        clearTimeout(timer);
        target = undefined;
        sameItem = undefined;
        toolbar = undefined;
      },
      sheet =>
        toolbar instanceof HTMLElement &&
        owned.has(toolbar) &&
        sheet.contains(toolbar)
    );
    if (
      !target ||
      !page.current() ||
      !enabled(target) ||
      (page.dialog && !page.dialog.contains(target))
    )
      page.released();
    else timer = setTimeout(page.released, 30000);

    return {
      dispose: page.released,
      restore() {
        const element = target;
        if (!element) return false;
        try {
          check();
          if (
            !page.current() ||
            !element.isConnected ||
            element.ownerDocument !== document ||
            element.closest('[role=toolbar]') !== toolbar ||
            !sameItem?.() ||
            !enabled(element) ||
            (page.dialog && !page.dialog.contains(element))
          )
            return false;
          const focused = document.activeElement;
          const parent = element.parentElement;
          if (
            focused &&
            focused !== document.body &&
            focused !== element &&
            !(parent && owned.has(parent) && focused.parentElement === parent)
          )
            return false;
          // Consume before focus events dispatch. A listener must not replay it.
          page.released();
          giveFocusBack(element, { preventScroll: true });
          return document.activeElement === element;
        } finally {
          page.released();
        }
      },
    };
  }
  return { announce, rememberFocus, keyboardGroup };
}
