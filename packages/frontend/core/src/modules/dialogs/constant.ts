import type { DocMode } from '@blocksuite/affine/model';

import type { ReadwiseReview } from '../integration/type';
import type { WorkspaceMetadata } from '../workspace';

export type SettingTab =
  | `plugin:${string}`
  | 'shortcuts'
  | 'notifications'
  | 'appearance'
  | 'about'
  | 'plans'
  | 'billing'
  | 'backup' // electron only
  | 'experimental-features'
  | 'editor'
  | 'account'
  | 'meetings'
  | `workspace:${'preference' | 'properties' | 'members' | 'storage' | 'billing' | 'license' | 'integrations' | 'embedding' | 'byok' | 'search'}`;

export type GLOBAL_DIALOG_SCHEMA = {
  'create-workspace': (props: { serverId?: string }) => {
    metadata: WorkspaceMetadata;
    defaultDocId?: string;
  };
  'import-workspace': () => {
    workspace: WorkspaceMetadata;
  };
  'import-template': (props: {
    templateName: string;
    templateMode: DocMode;
    snapshotUrl: string;
  }) => void;
  'sign-in': (props: { server?: string; step?: string }) => void;
  'change-password': (props: {
    server?: string;
    hasPassword?: boolean;
  }) => void;
  'verify-email': (props: { server?: string; changeEmail?: boolean }) => void;
  'enable-cloud': (props: {
    workspaceId: string;
    openPageId?: string;
    serverId?: string;
  }) => boolean;
  'deleted-account': () => void;
};

export type WORKSPACE_DIALOG_SCHEMA = {
  'readwise-import': (props: {
    review: ReadwiseReview;
  }) => 'completed' | 'cancelled' | 'unavailable';
  'member-picker': (props: {
    requester: { id: string; name: string };
    search: (
      query: string,
      after: string | undefined,
      signal: AbortSignal
    ) => Promise<{
      items: Array<{ id: string; name: string; avatarUrl?: string }>;
      nextAfter?: string;
    }>;
  }) => { id: string; name: string; avatarUrl?: string } | null;
  'page-revision': (props: {
    workspaceId: string;
    docId: string;
    timestamp: number;
    title: string;
    author: string | null;
    snapshot: Uint8Array;
  }) => 'closed' | 'unavailable';
  setting: (props: {
    activeTab?: SettingTab;
    scrollAnchor?: string;
    targetOnly?: boolean;
  }) => void;
  'doc-info': (props: { docId: string }) => void;
  'doc-selector': (props: {
    init: string[];
    onBeforeConfirm?: (ids: string[], cb: () => void) => void;
  }) => string[];
  'collection-selector': (props: {
    init: string[];
    onBeforeConfirm?: (ids: string[], cb: () => void) => void;
  }) => string[];
  'collection-editor': (props: {
    collectionId: string;
    mode?: 'page' | 'rule';
  }) => void;
  'tag-selector': (props: {
    init: string[];
    onBeforeConfirm?: (ids: string[], cb: () => void) => void;
  }) => string[];
  'date-selector': (props: {
    position?: [number, number, number, number]; // [x, y, width, height]
    onSelect?: (date?: string) => void;
  }) => string;
  import: () => {
    docIds: string[];
    entryId?: string;
    isWorkspaceFile?: boolean;
  };
};
