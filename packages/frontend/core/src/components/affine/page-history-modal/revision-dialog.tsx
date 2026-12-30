import { Loading } from '@affine/component';
import { Button } from '@affine/component/ui/button';
import { Modal } from '@affine/component/ui/modal';
import type {
  DialogComponentProps,
  WORKSPACE_DIALOG_SCHEMA,
} from '@affine/core/modules/dialogs';
import { useI18n } from '@affine/i18n';
import { lazy, Suspense } from 'react';

const RevisionPreview = lazy(() => import('./revision-preview'));
type Props = DialogComponentProps<WORKSPACE_DIALOG_SCHEMA['page-revision']>;

export function PageRevisionDialog(props: Props) {
  const { close, author, timestamp, title } = props;
  const t = useI18n();
  const date = new Intl.DateTimeFormat(
    document.documentElement.lang || navigator.language,
    {
      dateStyle: 'medium',
      timeStyle: 'long',
    }
  ).format(timestamp);
  return (
    <Modal
      open
      onOpenChange={open => {
        if (!open) close('closed');
      }}
      width="min(960px, calc(100dvw - 24px))"
      height="min(880px, 88dvh)"
      withoutCloseButton
      title={t['com.affine.plugins.history.preview']()}
      contentOptions={{
        style: {
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          padding: 16,
        },
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBlockEnd: 12,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            dir="auto"
            style={{
              whiteSpace: 'nowrap',
              textOverflow: 'ellipsis',
              overflow: 'hidden',
            }}
          >
            {title}
          </div>
          <div
            style={{
              fontSize: 13,
              overflowWrap: 'anywhere',
              maxHeight: '4em',
              overflow: 'auto',
            }}
          >
            <bdi>{date}</bdi> ·{' '}
            <bdi>
              {author || t['com.affine.plugins.confirm.history-unknown']()}
            </bdi>
          </div>
        </div>
        <Button onClick={() => close('closed')} style={{ minHeight: 44 }}>
          {t['com.affine.plugins.close']()}
        </Button>
      </div>
      <Suspense fallback={<Loading size={24} />}>
        <RevisionPreview {...props} />
      </Suspense>
    </Modal>
  );
}
