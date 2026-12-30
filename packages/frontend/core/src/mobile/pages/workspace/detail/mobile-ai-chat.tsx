import { IconButton } from '@affine/component';
import { bindChatRequestTarget } from '@affine/core/blocksuite/ai/provider/chat-request-routing';
import type { AffineEditorContainer } from '@affine/core/blocksuite/block-suite-editor';
import { AffineErrorBoundary } from '@affine/core/components/affine/affine-error-boundary';
import { EditorService } from '@affine/core/modules/editor';
import { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { useI18n } from '@affine/i18n';
import { Logo1Icon } from '@blocksuite/icons/rc';
import { useLiveData, useService } from '@toeverything/infra';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';

import * as styles from './mobile-ai-chat.css';
import { MobileAIChatDialog } from './mobile-ai-chat-dialog';

const ChatPanel = lazy(async () => {
  const { EditorChatPanel } =
    await import('@affine/core/desktop/pages/workspace/detail-page/tabs/chat');
  return { default: EditorChatPanel };
});

export function MobileAIChatButton() {
  const translations = useI18n();
  const editorState = useService(EditorService).editor;
  const editor = useLiveData(editorState.editorContainer$);
  const enabled = useLiveData(useService(FeatureFlagService).flags.enable_ai.$);
  const trashed = useLiveData(editorState.doc.meta$.map(meta => meta.trash));
  const scope = editor
    ? JSON.stringify([editor.doc.workspace.id, editor.doc.id])
    : '';
  const [opened, setOpened] = useState<{
    editor: AffineEditorContainer;
    scope: string;
  }>();
  const close = useCallback(() => setOpened(undefined), []);
  useEffect(() => setOpened(undefined), [editor, scope, enabled, trashed]);
  useEffect(() => {
    if (!editor || !enabled || trashed) return;
    return bindChatRequestTarget(
      () => editor.host,
      () => setOpened({ editor, scope }),
      editor.updateComplete
    );
  }, [editor, enabled, scope, trashed]);
  if (!enabled || trashed) return null;
  const title = translations['com.affine.ai.chat-panel.title']();
  return (
    <>
      <IconButton
        data-testid="mobile-ai-chat-button"
        size="24"
        icon={<Logo1Icon />}
        tooltip={title}
        aria-label={title}
        disabled={!editor}
        onClick={() => {
          if (editor) setOpened({ editor, scope });
        }}
      />
      {editor && opened?.editor === editor && opened.scope === scope && (
        <MobileAIChatDialog
          title={title}
          closeLabel={translations['com.affine.peek-view-controls.close']()}
          onClose={close}
        >
          <AffineErrorBoundary height="100%">
            <Suspense
              fallback={
                <div className={styles.loading} role="status">
                  {translations['com.affine.ai.chat-panel.loading-history']()}
                </div>
              }
            >
              <ChatPanel editor={editor} doc={editor.doc} surface="mobile" />
            </Suspense>
          </AffineErrorBoundary>
        </MobileAIChatDialog>
      )}
    </>
  );
}
