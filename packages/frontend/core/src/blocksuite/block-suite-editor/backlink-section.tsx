import { ToggleDownIcon } from '@blocksuite/icons/rc';
import * as Collapsible from '@radix-ui/react-collapsible';
import type { ReactNode } from 'react';

import * as styles from './bi-directional-link-panel.css';

/** Shared by the editor and read-only views. The caller owns persistence
 * of disclosure state, authorizes navigation and chooses the text renderer. */
export function BacklinkSection({
  open,
  onOpenChange,
  title,
  children,
  length,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  length?: number;
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={onOpenChange}>
      <Collapsible.Trigger className={styles.link}>
        {title}
        {length ? (
          <ToggleDownIcon className={styles.collapsedIcon} aria-hidden="true" />
        ) : null}
      </Collapsible.Trigger>
      <Collapsible.Content>{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

export function BacklinkPreviews({ children }: { children: ReactNode }) {
  return <div className={styles.linkPreviewContainer}>{children}</div>;
}

export const previewStyle = styles.linkPreview;
