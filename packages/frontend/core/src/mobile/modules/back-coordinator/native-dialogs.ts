type Registration = { dispose(): void };
type Register = (options: {
  enabled(): boolean;
  handle(): void;
  interactive: false;
}) => Registration;

export function observeNativeDialogs(register: Register, root = document) {
  const active = new Map<HTMLDialogElement, Registration>();
  const attach = (dialog: HTMLDialogElement) => {
    if (!dialog.open || !dialog.isConnected || active.has(dialog)) return;
    active.set(
      dialog,
      register({
        interactive: false,
        enabled: () => dialog.isConnected && dialog.open,
        handle: () => {
          if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) {
            dialog.close();
          }
        },
      })
    );
  };
  const refresh = (reopened: HTMLDialogElement[] = []) => {
    for (const [dialog, registration] of active) {
      if (!dialog.open || !dialog.isConnected || reopened.includes(dialog)) {
        registration.dispose();
        active.delete(dialog);
      }
    }
    for (const dialog of root.querySelectorAll<HTMLDialogElement>(
      'dialog[open]'
    )) {
      if (!reopened.includes(dialog)) attach(dialog);
    }
    for (const dialog of reopened) attach(dialog);
  };
  const hasDialog = (node: Node) =>
    node instanceof Element &&
    (node.tagName === 'DIALOG' || !!node.querySelector('dialog'));
  const observer = new MutationObserver(records => {
    const reopened: HTMLDialogElement[] = [];
    let relevant = false;
    for (const record of records) {
      if (
        record.type === 'attributes' &&
        record.target instanceof HTMLDialogElement
      ) {
        relevant = true;
        if (record.target.open) {
          const previous = reopened.indexOf(record.target);
          if (previous >= 0) reopened.splice(previous, 1);
          reopened.push(record.target);
        }
      } else if (
        [...record.addedNodes, ...record.removedNodes].some(hasDialog)
      ) {
        relevant = true;
      }
    }
    if (relevant) refresh(reopened);
  });
  observer.observe(root.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open'],
  });
  refresh();
  return () => {
    observer.disconnect();
    for (const registration of active.values()) registration.dispose();
    active.clear();
  };
}
