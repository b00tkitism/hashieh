import type {
  PolicyCommit,
  PolicyEdit,
  PolicyTarget,
  WorkspacePolicyReply,
} from './extension-policy';
import type { InboxCursor, InboxEntry, InboxScope } from './inbox';
import type {
  ApprovalApply,
  ApprovalReply,
  ApprovalRequest,
} from './record-approval';
import type { CommitApply, CommitReply, CommitRequest } from './record-commit';
import type {
  ConnectionApply,
  ConnectionReply,
  ConnectionRequest,
} from './record-connection';
import type {
  DeliveryApply,
  DeliveryReply,
  DeliveryRequest,
} from './record-delivery';
import type { EdgeApply, EdgeReply, EdgeRequest } from './record-edges';
import type { FileReply, FileRequest } from './record-files';
import type { HierarchyReply, HierarchyRequest } from './record-hierarchy';
import type { HistoryReply, HistoryRequest } from './record-history';
import type { JobApply, JobReply, JobRequest } from './record-jobs';
import type {
  MigrationApply,
  MigrationReply,
  MigrationRequest,
} from './record-migration';
import type { NoticeInput, NoticeReply } from './record-notices';
import type { QueryReply, QueryRequest } from './record-query';
import type {
  RemovalApply,
  RemovalReply,
  RemovalRequest,
} from './record-remove';
import type {
  SubmissionApply,
  SubmissionReply,
  SubmissionRequest,
} from './record-submissions';
import type { SyncApply, SyncReply, SyncRequest } from './record-sync';
import type { ViewApply, ViewReply, ViewRequest } from './record-views';
import type {
  PolicyApply,
  PolicyReply,
  PolicyRequest,
  RecordReply,
  RecordRequest,
} from './records';
export type { InboxCursor, InboxEntry, InboxScope };
export type RealtimeRequestName = keyof RealtimeRequestMap;
export type RealtimeTopicName = keyof RealtimeTopicMap;

export const WORKSPACE_MEMBERS_REQUEST_TAKE_MAX = 100;

export interface RealtimeRequestMap {
  'copilot.delegated.capabilities': {
    input: Record<string, never>;
    output: {
      pluginTools: 1;
      /**
       * Takes leases without a note, and `visible`. Older servers refuse a
       * lease with either.
       */
      workspaceTools?: 1;
    };
  };
  'copilot.delegated.editor.upsert': {
    input: DelegatedEditorLeaseInput;
    output: { ok: true; expiresAt: number };
  };
  'copilot.delegated.editor.release': {
    input: { clientId: string; editorStateId: string };
    output: { ok: true };
  };
  'copilot.delegated.tool.respond': {
    input: DelegatedToolResponse;
    output: { accepted: boolean };
  };
  'workspace.access.get': {
    input: { workspaceId: string };
    output: {
      accountId: string;
      workspaceId: string;
      access: WorkspaceAccessSnapshot;
      extensionPolicy?: 1;
      personalAccessEvents?: 1;
    };
  };
  'workspace.extensions.get': {
    input: PolicyTarget;
    output: WorkspacePolicyReply;
  };
  'workspace.extensions.review': {
    input: PolicyEdit;
    output: WorkspacePolicyReply;
  };
  'workspace.extensions.apply': {
    input: PolicyCommit;
    output: WorkspacePolicyReply;
  };
  'workspace.records': { input: RecordRequest; output: RecordReply };
  'workspace.records.delivery.apply': {
    input: DeliveryApply;
    output: DeliveryReply;
  };
  'workspace.records.delivery': {
    input: DeliveryRequest;
    output: DeliveryReply;
  };
  'workspace.records.submissions.apply': {
    input: SubmissionApply;
    output: SubmissionReply;
  };
  'workspace.records.submissions': {
    input: SubmissionRequest;
    output: SubmissionReply;
  };
  'workspace.records.connection.apply': {
    input: ConnectionApply;
    output: ConnectionReply;
  };
  'workspace.records.connection': {
    input: ConnectionRequest;
    output: ConnectionReply;
  };
  'workspace.records.jobs.apply': { input: JobApply; output: JobReply };
  'workspace.records.jobs': { input: JobRequest; output: JobReply };
  'workspace.records.approval.apply': {
    input: ApprovalApply;
    output: ApprovalReply;
  };
  'workspace.records.approval': {
    input: ApprovalRequest;
    output: ApprovalReply;
  };
  'workspace.records.edges.apply': { input: EdgeApply; output: EdgeReply };
  'workspace.records.edges': { input: EdgeRequest; output: EdgeReply };
  'workspace.records.checkpoint.apply': { input: SyncApply; output: SyncReply };
  'workspace.records.checkpoint': { input: SyncRequest; output: SyncReply };
  'workspace.records.remove.apply': {
    input: RemovalApply;
    output: RemovalReply;
  };
  'workspace.records.remove': { input: RemovalRequest; output: RemovalReply };
  'workspace.records.hierarchy': {
    input: HierarchyRequest;
    output: HierarchyReply;
  };
  'workspace.records.migration.apply': {
    input: MigrationApply;
    output: MigrationReply;
  };
  'workspace.records.migration': {
    input: MigrationRequest;
    output: MigrationReply;
  };
  'workspace.records.views.apply': { input: ViewApply; output: ViewReply };
  'workspace.records.views': { input: ViewRequest; output: ViewReply };
  'workspace.records.history': { input: HistoryRequest; output: HistoryReply };
  'workspace.records.commit': { input: CommitRequest; output: CommitReply };
  'workspace.records.commit.apply': { input: CommitApply; output: CommitReply };
  'workspace.records.file': { input: FileRequest; output: FileReply };
  'workspace.records.query': { input: QueryRequest; output: QueryReply };
  'workspace.records.access': { input: PolicyRequest; output: PolicyReply };
  'workspace.records.apply': { input: PolicyApply; output: PolicyReply };
  'workspace.documents.page': {
    input: {
      workspaceId: string;
      accountId: string;
      after?: string;
      only?: string[];
      limit: number;
    };
    output: {
      workspaceId: string;
      accountId: string;
      ids: string[];
      hasMore: boolean;
    };
  };
  'workspace.config.get': {
    input: { workspaceId: string };
    output: {
      accountId: string;
      workspaceId: string;
      config: WorkspaceConfigSnapshot;
    };
  };
  'workspace.member-roles.get': {
    input: { workspaceId: string; skip: number; take: number };
    output: {
      accountId: string;
      workspaceId: string;
      members: Array<
        Pick<WorkspaceMemberSnapshot, 'id' | 'role' | 'name' | 'avatarUrl'>
      >;
      hasMore: boolean;
    };
  };
  'workspace.people.get': {
    input: { workspaceId: string } & WorkspacePeopleQuery;
    output: {
      accountId: string;
      workspaceId: string;
      members: WorkspacePerson[];
      hasMore: boolean;
    };
  };
  'workspace.members.get': {
    input: {
      workspaceId: string;
      skip?: number;
      take?: number;
      query?: string;
    };
    output: { members: WorkspaceMemberSnapshot[]; memberCount: number };
  };
  'workspace.invite-link.get': {
    input: { workspaceId: string };
    output: { inviteLink: WorkspaceInviteLinkSnapshot | null };
  };
  'workspace.invitation.status': {
    input: { workspaceId: string };
    output: InvitationStatus;
  };
  'workspace.invitation.review': {
    input: {
      workspaceId: string;
      action: InvitationAction;
      days: InvitationDays | null;
    };
    output: { review: InvitationReview | null };
  };
  'workspace.invitation.apply': {
    input: { review: InvitationReview };
    output:
      | { stale: true }
      | (InvitationStatus & {
          stale: false;
          action: InvitationAction;
          /** Only the host's confirmed clipboard action can receive an address. */
          url?: string;
        });
  };
  'doc.access.list': {
    input: {
      workspaceId: string;
      docId: string;
      after?: string;
      limit: number;
    };
    output: DocumentAccessPage;
  };
  'doc.grant.review': {
    input: { workspaceId: string; docId: string; change: DirectGrantChange };
    output: { review: DocumentGrantReview | null; sharedTitle: string | null };
  };
  'doc.grant.apply': {
    input: { review: DocumentGrantReview };
    output:
      | { stale: true }
      | {
          stale: false;
          accountId: string;
          workspaceId: string;
          docId: string;
          targetUserId: string;
          role: GrantRole | null;
          previousRole: AccessRole | null;
        };
  };
  'doc.public-link.get': {
    input: { workspaceId: string; docId: string };
    output: PublicLinkState;
  };
  'doc.public-links.list': {
    input: { workspaceId: string; after?: string; limit: number };
    output: {
      accountId: string;
      workspaceId: string;
      items: { docId: string; mode: number }[];
      nextAfter?: string;
    };
  };
  'doc.public-link.review': {
    input: { workspaceId: string; docId: string; action: PublicLinkAction };
    output: { review: PublicLinkReview | null; sharedTitle: string | null };
  };
  'doc.public-link.apply': {
    input: { review: PublicLinkReview };
    output: { stale: true } | (PublicLinkState & { stale: false });
  };
  'doc.history.list': {
    input: {
      workspaceId: string;
      docId: string;
      before?: number;
      limit: number;
    };
    output:
      | HistoryFailure
      | (HistoryScope & { items: HistoryEntry[]; more: boolean });
  };
  'doc.history.inspect': {
    input: {
      workspaceId: string;
      docId: string;
      timestamp: number;
      mode: HistoryMode;
    };
    output: HistoryFailure | HistoryContent;
  };
  'doc.history.review': {
    input: { workspaceId: string; docId: string; timestamp: number };
    output:
      | HistoryFailure
      | { review: HistoryReview; sharedTitle: string | null };
  };
  'doc.history.apply': {
    input: { review: HistoryReview };
    output:
      | HistoryFailure
      | (HistoryScope & {
          timestamp: number;
          archivedAt: number;
          updatedAt: number;
        });
  };
  'doc.trash.review': {
    input: { workspaceId: string; docId: string };
    output: { review: TrashReview | null; sharedTitle: string | null };
  };
  'doc.share-state.get': {
    input: { workspaceId: string; docId: string };
    output: { state: DocShareStateSnapshot | null };
  };
  'doc.grants.get': {
    input: { workspaceId: string; docId: string; pagination: PaginationInput };
    output: PaginatedDocGrantedUsersSnapshot;
  };
  'user.profile.get': {
    input: Record<string, never>;
    output: { user: CurrentUserProfileSnapshot | null };
  };
  'user.settings.get': {
    input: Record<string, never>;
    output: { settings: UserSettingsSnapshot };
  };
  'mention.review': {
    input: { workspaceId: string; docId: string; request: MentionRequest };
    output:
      | MentionFailure
      | { review: MentionReview; sharedTitle: string | null };
  };
  'mention.apply': {
    input: { review: MentionReview };
    output:
      | MentionFailure
      | ({ accountId: string; workspaceId: string; docId: string } & (
          | { status: 'inserted' | 'updated'; updatedAt: number }
          | { status: 'posted'; id: string; threadId: string }
        ));
  };
  'inbox.page': {
    input: InboxScope & {
      after?: InboxCursor;
      limit: number;
      unreadOnly: boolean;
    };
    output: InboxScope & { items: InboxEntry[]; hasMore: boolean };
  };
  'inbox.get': {
    input: InboxScope & { id: string };
    output: InboxScope & { item: InboxEntry | null };
  };
  'inbox.mark-read': {
    input: InboxScope & { id: string };
    output: InboxScope & { changed: boolean | null };
  };
  'inbox.unread': {
    input: InboxScope;
    output: InboxScope & { count: number };
  };
  'notification.records': {
    input: NoticeInput;
    output: NoticeReply;
  };
  'notification.count.get': {
    input: Record<string, never>;
    output: { count: number };
  };
  'comment.entries.get': {
    input: CommentEntryQuery;
    output: CommentScope & {
      items: CommentEntrySnapshot[];
      hasMore: boolean;
      stale: boolean;
    };
  };
  'comment.snapshot.replace': {
    input: CommentScope & {
      id: string;
      kind: 'comment' | 'reply';
      expectedUpdatedAt: number;
      snapshot: Record<string, unknown>;
    };
    output: CommentScope &
      ({ status: 'updated'; updatedAt: number } | { status: 'stale' });
  };
  'comment.changes.get': {
    input: {
      workspaceId: string;
      docId: string;
      after?: string;
      first?: number;
    };
    output: {
      changes: CommentChangeSnapshot[];
      startCursor: string;
      endCursor: string;
      hasNextPage: boolean;
    };
  };
  'workspace.embedding.progress.get': {
    input: { workspaceId: string };
    output: { total: number; embedded: number };
  };
  'copilot.transcript.task.get': {
    input: {
      workspaceId: string;
      blobId?: string;
      taskId?: string;
    };
    output: { task: unknown | null };
  };
  'copilot.transcript.task.retry': {
    input: {
      workspaceId: string;
      taskId: string;
    };
    output: { task: unknown | null };
  };
  'user.quota-state.get': {
    input: Record<string, never>;
    output: { accountId: string; state: UserQuotaStateSnapshot };
  };
  'workspace.quota-state.get': {
    input: { workspaceId: string };
    output: {
      accountId: string;
      workspaceId: string;
      state: WorkspaceQuotaStateSnapshot;
    };
  };
}

export type WorkspaceRoleSnapshot =
  | 'Owner'
  | 'Admin'
  | 'Collaborator'
  | 'External'
  | string;

export type DocRoleSnapshot =
  | 'Owner'
  | 'Manager'
  | 'Editor'
  | 'Commenter'
  | 'Reader'
  | 'External'
  | string;

export type PublicDocModeSnapshot = 'Page' | 'Edgeless' | string;

export interface WorkspaceAccessSnapshot {
  role: WorkspaceRoleSnapshot;
  permissions: Record<string, boolean>;
  team: boolean;
}

export interface WorkspaceConfigSnapshot {
  enableAi: boolean;
  enableSharing: boolean;
  enableUrlPreview: boolean;
  enableDocEmbedding: boolean;
}

export type WorkspacePerson = Pick<
  WorkspaceMemberSnapshot,
  'id' | 'name' | 'avatarUrl'
>;
export type WorkspacePeopleQuery =
  | { memberId: string }
  | { query: string; after?: string; take: number };

export interface WorkspaceMemberSnapshot {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  permission: WorkspaceRoleSnapshot;
  role: WorkspaceRoleSnapshot;
  inviteId: string;
  emailVerified: boolean | null;
  status: string;
}

export interface WorkspaceInviteLinkSnapshot {
  link: string;
  expireTime: string;
}

export interface PublicLinkState {
  workspaceId: string;
  accountId: string;
  docId: string;
  /** Null when the note is private. */
  mode: number | null;
}

export type PublicLinkAction =
  | 'publish_page'
  | 'publish_edgeless'
  | 'change_page'
  | 'change_edgeless'
  | 'copy'
  | 'revoke';

export interface ReviewedNoteRevision {
  updatedAt: number;
  rootUpdatedAt: number | null;
  lifecycleUpdatedAt: number | null;
  trashedAt: number | null;
}

// Membership mutations use authenticated HTTP so the normal invitation
// service has the real request for quota and abuse checks.
export type MembershipChange =
  | { action: 'invite'; email: string }
  | { action: 'approve'; userId: string }
  | { action: 'remove'; userId: string; pending: boolean }
  | { action: 'role'; userId: string; role: 'member' | 'admin' };
export interface PendingMembership {
  userId: string;
  name: string;
  state: 'pending' | 'waiting_review' | 'waiting_seat';
  source: 'email' | 'link';
  role: 'member' | 'admin';
  createdAt: number;
}
export interface MembershipPage {
  accountId: string;
  workspaceId: string;
  items: PendingMembership[];
  more: boolean;
}
export interface MembershipReview {
  workspaceId: string;
  accountId: string;
  workspaceName: string | null;
  change: MembershipChange;
  target: {
    userId: string;
    name: string;
    email: string | null;
    role: PendingMembership['role'];
    state: 'active' | PendingMembership['state'];
    source: PendingMembership['source'] | null;
    revision: string;
  } | null;
  permissionGeneration: string;
  invitationGeneration: string | null;
  reviewedAt: number;
}
export type MembershipRequest =
  | { op: 'list'; after?: string; limit: number }
  | { op: 'review'; change: MembershipChange }
  | { op: 'apply'; review: MembershipReview };
export type MembershipResponse =
  | { error: 'invalid' | 'limit' | 'permission_denied' | 'stale' }
  | MembershipPage
  | { review: MembershipReview }
  | {
      workspaceId: string;
      accountId: string;
      applied: MembershipChange['action'];
    };

export type InvitationDays = 1 | 3 | 7 | 30;
export type InvitationAction = 'generate' | 'renew' | 'copy' | 'revoke';
export interface InvitationStatus {
  accountId: string;
  workspaceId: string;
  expiresAt: number | null;
}
export interface InvitationReview extends InvitationStatus {
  workspaceName: string | null;
  action: InvitationAction;
  days: InvitationDays | null;
  reviewedAt: number;
  permissionGeneration: string;
  revision: string;
  connectionId: string;
}

export type GrantRole = 'reader' | 'commenter' | 'editor' | 'manager';
export type AccessRole = GrantRole | 'none' | 'external' | 'owner';
export interface EffectiveDocumentAccess {
  role: AccessRole;
  allowed: string[];
}
export interface DocumentGrantPerson {
  id: string;
  name: string;
  available: boolean;
  member: boolean;
  direct: AccessRole | null;
  effective: EffectiveDocumentAccess;
}
export interface DocumentAccessPage {
  accountId: string;
  workspaceId: string;
  docId: string;
  defaults: {
    workspace: AccessRole;
    note: AccessRole | null;
    member: EffectiveDocumentAccess;
    public: EffectiveDocumentAccess;
  };
  items: DocumentGrantPerson[];
  nextAfter: string | null;
}
export interface DirectGrantChange {
  action: 'grant' | 'change' | 'revoke';
  targetUserId: string;
  role: GrantRole | null;
}

export interface ReviewedNote {
  connectionId: string;
  workspaceId: string;
  accountId: string;
  docId: string;
  revision: ReviewedNoteRevision;
  permissionGeneration: string;
  reviewedAt: number;
}

export type MentionFailure = {
  error: 'limit' | 'unavailable' | 'stale' | 'not_found';
};
export interface MentionRequest {
  requestId: string;
  memberId: string;
  docTitle: string;
  draft:
    | {
        kind: 'note';
        blockId: string;
        text: string;
        offset: number;
        replace?: { member: string; notification?: string };
        mode: 'page' | 'edgeless';
      }
    | {
        kind: 'comment';
        threadId: string | null;
        snapshot: Record<string, unknown>;
      };
}
export interface MentionReview extends ReviewedNote {
  request: MentionRequest;
  replaced?: { id: string; name: string };
  recipient: { id: string; name: string };
  others: { id: string; name: string }[];
  thread: {
    id: string;
    author: { id: string; name: string };
    updatedAt: number;
    mode: 'page' | 'edgeless';
  } | null;
  published: boolean;
}

export type HistoryMode = 'preview' | 'compare' | 'check';
export interface HistoryScope {
  accountId: string;
  workspaceId: string;
  docId: string;
}
export type HistoryFailure = {
  error: 'stale' | 'unavailable' | 'limit' | 'not_found';
};
export interface HistoryEntry {
  timestamp: number;
  expiresAt: number;
  author: { id: string; name: string } | null;
  version: string;
}
export interface HistoryContent extends HistoryScope {
  selected: HistoryEntry;
  title: string | null;
  snapshot: string | null;
  current: string | null;
  updatedAt: number;
  permissionGeneration: string;
}
export interface HistoryReview extends ReviewedNote {
  selected: HistoryEntry;
  title: string;
  published: boolean;
}

export interface DocumentGrantReview extends ReviewedNote {
  action: DirectGrantChange['action'];
  role: GrantRole | null;
  target: DocumentGrantPerson;
  proposed: EffectiveDocumentAccess;
  /** Conditional result for an unavailable account with the same ID. */
  ifReactivated: EffectiveDocumentAccess | null;
}

export interface PublicLinkReview extends ReviewedNote {
  action: PublicLinkAction;
  currentMode: number | null;
}

/** Only a precondition. The storage transaction always checks the actor and permissions. */
export interface TrashReview {
  kind: 'delete_trashed';
  accountId: string;
  workspaceId: string;
  docId: string;
  trashedAt: number;
  updatedAt: number;
  reviewedAt: number;
  rootUpdatedAt: number | null;
}

export interface DocShareStateSnapshot {
  public: boolean;
  mode: PublicDocModeSnapshot;
  defaultRole: DocRoleSnapshot;
}

export interface PaginationInput {
  first: number;
  offset?: number;
  after?: string;
}

export interface DocGrantedUserSnapshot {
  role: DocRoleSnapshot;
  user: {
    id: string;
    name: string;
    email: string;
    avatarUrl: string | null;
  };
}

export interface PaginatedDocGrantedUsersSnapshot {
  totalCount: number;
  pageInfo: {
    endCursor: string | null;
    hasNextPage: boolean;
  };
  edges: { node: DocGrantedUserSnapshot }[];
}

export interface CurrentUserProfileSnapshot {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  hasPassword: boolean | null;
  avatarUrl: string | null;
  features: string[];
}

export interface UserSettingsSnapshot {
  receiveInvitationEmail: boolean;
  receiveMentionEmail: boolean;
  receiveCommentEmail: boolean;
}

export type CommentChangeActionSnapshot = 'update' | 'delete';

export type CommentScope = {
  accountId: string;
  workspaceId: string;
  docId: string;
};
export type CommentEntryQuery = {
  workspaceId: string;
  docId: string;
  limit: number;
  id?: string;
  threadId?: string;
  after?: string;
};
export type CommentEntrySnapshot = {
  id: string;
  kind: 'comment' | 'reply';
  threadId: string;
  user: WorkspacePerson;
  createdAt: number;
  updatedAt: number;
  resolved: boolean;
  /** This is the thread's mode, including on replies and oversized bodies. */
  mode: 'page' | 'edgeless';
  /** Only the snapshot and quote are returned. Each has a separate limit. */
  content: unknown;
};

export interface CommentChangeSnapshot {
  id: string;
  action: CommentChangeActionSnapshot;
  item: object;
  commentId: string | null;
}

export interface UserQuotaStateSnapshot {
  plan: string;
  seatLimit: number;
  blobLimit: number;
  storageQuota: number;
  usedStorageQuota: number;
  historyPeriodSeconds: number;
  copilotActionLimit?: number;
  unlimitedCopilot: boolean;
}

export interface WorkspaceQuotaStateSnapshot {
  plan: string;
  ownerUserId: string;
  usesOwnerQuota: boolean;
  seatLimit: number;
  memberCount: number;
  overcapacityMemberCount: number;
  blobLimit: number;
  storageQuota: number;
  usedStorageQuota: number;
  historyPeriodSeconds: number;
  readonly: boolean;
  readonlyReasons: string[];
  unlimitedCopilot: boolean;
}

export type NotificationCountChangedReason =
  | 'created'
  | 'read'
  | 'read-all'
  | 'expired-cleanup'
  | 'resync';

export type WorkspaceEmbeddingProgressReason =
  | 'queued'
  | 'progress'
  | 'finished'
  | 'failed'
  | 'resync';

export interface RealtimeTopicMap {
  'copilot.delegated.tool.requested': {
    input: { clientId: string };
    event: DelegatedToolRequest | DelegatedToolCancel;
  };
  'workspace.access.changed': {
    input: { workspaceId: string; self?: true };
    // True on a roster refresh when affected users receive a separate event.
    event: { changed: true; reason: string; personalAccessEvents?: true };
  };
  'workspace.records.policy.changed': {
    input: { workspaceId: string };
    event: { changed: true; reason: string };
  };
  'workspace.extensions.changed': {
    input: { workspaceId: string };
    event: { changed: true; reason: string };
  };
  'workspace.config.changed': {
    input: { workspaceId: string };
    event: { changed: true; reason: string };
  };
  'workspace.members.changed': {
    input: { workspaceId: string };
    event: { changed: true; reason: string };
  };
  'workspace.invite-link.changed': {
    input: { workspaceId: string };
    event: { changed: true; reason: string };
  };
  'doc.share-state.changed': {
    input: { workspaceId: string; docId: string };
    event: { changed: true; reason: string };
  };
  'doc.grants.changed': {
    input: { workspaceId: string; docId: string };
    event: { changed: true; reason: string };
  };
  'user.profile.changed': {
    input: Record<string, never>;
    event: { changed: true; reason: string };
  };
  'user.settings.changed': {
    input: Record<string, never>;
    event: { changed: true; reason: string };
  };
  'notification.records.changed': {
    input: Record<string, never>;
    event: { changed: true };
  };
  'notification.count.changed': {
    input: Record<string, never>;
    event: {
      count: number;
      reason: NotificationCountChangedReason;
    };
  };
  'comment.changed': {
    input: {
      workspaceId: string;
      docId: string;
    };
    event: {
      changed: true;
      cursor?: string;
    };
  };
  'workspace.embedding.progress.changed': {
    input: { workspaceId: string };
    event: {
      total?: number;
      embedded?: number;
      reason: WorkspaceEmbeddingProgressReason;
    };
  };
  'copilot.transcript.task.changed': {
    input: {
      workspaceId: string;
      taskId: string;
    };
    event: {
      taskId: string;
      status: string;
      error?: string;
    };
  };
  'user.quota-state.changed': {
    input: Record<string, never>;
    event: { changed: true };
  };
  'workspace.quota-state.changed': {
    input: { workspaceId: string };
    event: { changed: true };
  };
}

export type DelegatedToolName =
  | 'frontend_get_editor_state'
  | 'frontend_read_selection'
  | 'frontend_read_nodes'
  | 'frontend_snapshot_document'
  | 'frontend_list_plugin_tools'
  | 'frontend_invoke_plugin_tool';

export interface DelegatedEditorLeaseInput {
  clientId: string;
  sessionId: string;
  workspaceId: string;
  /** Missing, as `mode`, for a chat that has no note. */
  docId?: string;
  editorStateId: string;
  mode?: 'page' | 'edgeless';
  readonly: boolean;
  focused: boolean;
  /** The user can see the chat, which is enough for plugin tools. */
  visible?: boolean;
  capabilities: DelegatedToolName[];
}

export interface DelegatedToolIdentity {
  requestId: string;
  runId: string;
  toolCallId: string;
  sessionId: string;
  workspaceId: string;
  docId?: string;
  clientId: string;
  editorStateId: string;
}

export interface DelegatedToolRequest extends DelegatedToolIdentity {
  type: 'request';
  tool: DelegatedToolName;
  args: Record<string, unknown>;
  deadlineAt: number;
}

export interface DelegatedToolCancel extends DelegatedToolIdentity {
  type: 'cancel';
  reason: 'aborted' | 'timeout' | 'disconnect';
}

export interface DelegatedToolResponse extends DelegatedToolIdentity {
  result?: unknown;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export type RealtimeRequestInputOf<Op extends RealtimeRequestName> =
  RealtimeRequestMap[Op]['input'];
export type RealtimeRequestOutputOf<Op extends RealtimeRequestName> =
  RealtimeRequestMap[Op]['output'];
export type RealtimeTopicInputOf<Topic extends RealtimeTopicName> =
  RealtimeTopicMap[Topic]['input'];
export type RealtimeTopicEventOf<Topic extends RealtimeTopicName> =
  RealtimeTopicMap[Topic]['event'];

export type RealtimeError = {
  name: string;
  message: string;
  code?: string;
};

export type RealtimeAck<T> = { data: T } | { error: RealtimeError };

export type RealtimeRequestId = string;
export type RealtimeSubscriptionId = string;

export type RealtimeRequestEnvelope<
  Op extends RealtimeRequestName = RealtimeRequestName,
> = {
  requestId?: RealtimeRequestId;
  op: Op;
  input: RealtimeRequestInputOf<Op>;
  clientVersion?: string;
};

export type RealtimeRequestInput<
  Op extends RealtimeRequestName = RealtimeRequestName,
> = Op extends RealtimeRequestName
  ? {
      op: Op;
      input: RealtimeRequestInputOf<Op>;
      timeoutMs?: number;
    }
  : never;

export type RealtimeRequestOutput<
  Op extends RealtimeRequestName = RealtimeRequestName,
> = RealtimeRequestOutputOf<Op>;

export type RealtimeSubscribeEnvelope<
  Topic extends RealtimeTopicName = RealtimeTopicName,
> = {
  subscriptionId?: RealtimeSubscriptionId;
  topic: Topic;
  input: RealtimeTopicInputOf<Topic>;
  clientVersion?: string;
};

export type RealtimeSubscribeInput<
  Topic extends RealtimeTopicName = RealtimeTopicName,
> = Topic extends RealtimeTopicName
  ? {
      topic: Topic;
      input: RealtimeTopicInputOf<Topic>;
    }
  : never;

export type RealtimeUnsubscribeEnvelope = {
  subscriptionId?: RealtimeSubscriptionId;
  topic: RealtimeTopicName;
  input: RealtimeTopicInputOf<RealtimeTopicName>;
  clientVersion?: string;
};

export type RealtimeReadyEvent = {
  type: 'ready';
  snapshot?: unknown;
};

export type RealtimeSubscriptionReady = RealtimeReadyEvent;

export type RealtimeEvent<Topic extends RealtimeTopicName = RealtimeTopicName> =
  Topic extends RealtimeTopicName
    ? {
        topic: Topic;
        inputKey: string;
        seq?: number;
        sentAt: number;
        event: RealtimeTopicEventOf<Topic>;
      }
    : never;

export type RealtimeTopicEvent<
  Topic extends RealtimeTopicName = RealtimeTopicName,
> = RealtimeTopicEventOf<Topic> | RealtimeReadyEvent;

export type RealtimeStatus = {
  endpoint?: string;
  connected: boolean;
  connecting: boolean;
  subscriptions: number;
  lastError?: RealtimeError;
};

export type RealtimeConfigureInput = {
  endpoint: string;
  isSelfHosted: boolean;
  authenticated: boolean;
  clientVersion?: string;
};

export function getRealtimeInputKey(input: unknown): string {
  if (
    input === undefined ||
    typeof input === 'function' ||
    typeof input === 'symbol'
  ) {
    return 'null';
  }
  if (input === null || typeof input !== 'object') {
    return JSON.stringify(input);
  }
  if (Array.isArray(input)) {
    return `[${input.map(getRealtimeInputKey).join(',')}]`;
  }
  if (input instanceof Date) {
    return JSON.stringify(input.toJSON());
  }
  const record = input as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter(key => {
      const property = record[key];
      return (
        property !== undefined &&
        typeof property !== 'function' &&
        typeof property !== 'symbol'
      );
    })
    .sort()
    .map(key => `${JSON.stringify(key)}:${getRealtimeInputKey(record[key])}`)
    .join(',')}}`;
}
