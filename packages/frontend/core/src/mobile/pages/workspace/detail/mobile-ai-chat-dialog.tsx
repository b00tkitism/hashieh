import { CloseIcon } from '@blocksuite/icons/rc';
import { type PropsWithChildren, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

import * as styles from './mobile-ai-chat.css';

export function MobileAIChatDialog({
  title,
  closeLabel,
  onClose,
  children,
}: PropsWithChildren<{
  title: string;
  closeLabel: string;
  onClose(): void;
}>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    const background = Array.from(document.body.children).filter(
      (sibling): sibling is HTMLElement =>
        sibling instanceof HTMLElement && sibling !== element && !sibling.inert
    );
    const handleClose = () => {
      if (!element.open) onClose();
    };
    for (const sibling of background) sibling.inert = true;
    element.addEventListener('close', handleClose);
    element.show();
    closeButton.current?.focus();
    return () => {
      element.removeEventListener('close', handleClose);
      element.close();
      for (const sibling of background) sibling.inert = false;
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [onClose]);
  return createPortal(
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-label={title}
      data-testid="mobile-ai-chat"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.nativeEvent.isComposing && !event.repeat) onClose();
        }
      }}
    >
      <header className={styles.header}>
        <span>{title}</span>
        <button
          ref={closeButton}
          type="button"
          className={styles.close}
          aria-label={closeLabel}
          onClick={onClose}
        >
          <CloseIcon width={24} height={24} />
        </button>
      </header>
      <div className={styles.body}>{children}</div>
    </dialog>,
    document.body
  );
}
