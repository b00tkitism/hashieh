import { FlexWrapper, Input, notify, Wrapper } from '@affine/component';
import { Button } from '@affine/component/ui/button';
import { useCatchEventCallback } from '@affine/core/components/hooks/use-catch-event-hook';
import { Upload } from '@affine/core/components/pure/file-upload';
import { WorkspaceAvatar } from '@affine/core/components/workspace-avatar';
import { WorkspaceServerService } from '@affine/core/modules/cloud';
import { WorkspacePermissionService } from '@affine/core/modules/permissions';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { validateAndReduceImage } from '@affine/core/utils/reduce-image';
import { UNTITLED_WORKSPACE_NAME } from '@affine/env/constant';
import { useI18n } from '@affine/i18n';
import { CameraIcon } from '@blocksuite/icons/rc';
import { LiveData, useLiveData, useService } from '@toeverything/infra';
import type { KeyboardEvent } from 'react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { map } from 'rxjs';

import { profileWriter } from './profile-write';
import * as style from './style.css';

export const ProfilePanel = ({ compact = false }: { compact?: boolean }) => {
  const t = useI18n();

  const workspace = useService(WorkspaceService).workspace;
  const permissionService = useService(WorkspacePermissionService);
  const servers = useService(WorkspaceServerService);
  const isOwner = useLiveData(permissionService.permission.isOwner$);
  useEffect(() => {
    permissionService.permission.revalidate();
  }, [permissionService]);
  const workspaceIsReady = useLiveData(
    useMemo(() => {
      return workspace
        ? LiveData.from(
            workspace.engine.doc
              .docState$(workspace.id)
              .pipe(map(v => v.ready)),
            false
          )
        : null;
    }, [workspace])
  );
  const currentName = useLiveData(workspace.name$);
  const name = currentName ?? UNTITLED_WORKSPACE_NAME;
  const [draft, setDraft] = useState<{ base?: string; value: string }>();
  // A mobile toast covers the Back button and can keep focus after a tap.
  // Keep the result with the input so it is announced without blocking navigation.
  const [notice, setNotice] = useState<'saved' | 'failed'>();
  const input = draft?.value ?? name;
  const conflict = draft && draft.base !== currentName && input !== name;
  const canEdit = !!(isOwner && workspaceIsReady);
  const writer = useRef<ReturnType<typeof profileWriter> | null>(null);
  useLayoutEffect(() => {
    if (!canEdit) return;
    const instance = profileWriter(
      workspace,
      servers,
      permissionService.permission.isOwner$,
      validateAndReduceImage
    );
    writer.current = instance;
    return () => {
      writer.current = null;
      instance.dispose();
    };
  }, [canEdit, workspace, permissionService, servers]);
  const failed = useCallback(() => {
    if (compact) return setNotice('failed');
    notify.error({
      title: t['com.affine.settings.workspace.profile-unavailable'](),
    });
  }, [t, compact]);
  const handleClick = useCallback(() => {
    const active = writer.current;
    if (!active || !draft || conflict || input === name) return;
    void active
      .name(draft.base, input)
      .then(() => {
        if (writer.current !== active) return;
        setDraft(prev => (prev === draft ? undefined : prev));
        if (compact) setNotice('saved');
        else notify.success({ title: t['Update workspace name success']() });
      })
      .catch(failed);
  }, [conflict, draft, input, name, t, failed, compact]);
  const handleSetInput = useCallback(
    (value: string) => {
      setNotice(undefined);
      setDraft(old =>
        value === name
          ? undefined
          : { base: old ? old.base : currentName, value }
      );
    },
    [currentName, name]
  );
  const handleKeyUp = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.code === 'Enter' && !e.nativeEvent.isComposing) handleClick();
    },
    [handleClick]
  );
  const handleRemoveUserAvatar = useCatchEventCallback(async () => {
    setNotice(undefined);
    await writer.current?.avatar(null).catch(failed);
  }, [failed]);
  const handleUploadAvatar = useCallback(
    (file: File) => {
      setNotice(undefined);
      void writer.current?.avatar(file).catch(failed);
    },
    [failed]
  );
  const canAdjustAvatar = canEdit;

  return (
    <div className={style.profileWrapper} data-compact={compact}>
      <Upload
        accept="image/gif,image/jpeg,image/jpg,image/png,image/svg"
        fileChange={handleUploadAvatar}
        data-testid="upload-avatar"
        disabled={!canAdjustAvatar}
      >
        <WorkspaceAvatar
          meta={workspace.meta}
          size={56}
          name={name}
          rounded={8}
          colorfulFallback
          hoverIcon={isOwner ? <CameraIcon /> : undefined}
          onRemove={canAdjustAvatar ? handleRemoveUserAvatar : undefined}
          avatarTooltipOptions={
            canAdjustAvatar
              ? { content: t['Click to replace photo']() }
              : undefined
          }
          removeTooltipOptions={
            canAdjustAvatar ? { content: t['Remove photo']() } : undefined
          }
          data-testid="workspace-setting-avatar"
          removeButtonProps={{
            ['data-testid' as string]: 'workspace-setting-remove-avatar-button',
          }}
        />
      </Upload>

      <Wrapper marginLeft={compact ? 0 : 20}>
        <div className={style.label}>{t['Workspace Name']()}</div>
        <FlexWrapper alignItems="center" flexGrow="1">
          <Input
            disabled={!canEdit}
            value={input}
            style={{
              width: compact ? 'min(50vw, 220px)' : 280,
              height: compact ? 40 : 32,
            }}
            aria-label={t['Workspace Name']()}
            data-testid="workspace-name-input"
            placeholder={t['Workspace Name']()}
            maxLength={64}
            minLength={0}
            onChange={handleSetInput}
            onKeyUp={handleKeyUp}
          />
          {input === name ? null : (
            <Button
              data-testid="save-workspace-name"
              disabled={!canEdit || !!conflict}
              onClick={handleClick}
              style={{
                marginInlineStart: '12px',
              }}
            >
              {t['com.affine.editCollection.save']()}
            </Button>
          )}
        </FlexWrapper>
        {compact && (
          <div
            role="status"
            aria-live="polite"
            style={{ maxWidth: 'min(60vw, 260px)' }}
          >
            {notice === 'saved' && !draft
              ? t['Update workspace name success']()
              : notice === 'failed'
                ? t['com.affine.settings.workspace.profile-unavailable']()
                : null}
          </div>
        )}
        {conflict && (
          <div role="alert">
            {t['com.affine.settings.workspace.profile-conflict']({ name })}
            <Button onClick={() => setDraft(undefined)}>
              {t['com.affine.settings.workspace.profile-reload']()}
            </Button>
            <Button
              onClick={() => setDraft({ base: currentName, value: input })}
            >
              {t['com.affine.settings.workspace.profile-keep']()}
            </Button>
          </div>
        )}
      </Wrapper>
    </div>
  );
};
