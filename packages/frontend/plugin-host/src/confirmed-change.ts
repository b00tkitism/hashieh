import { I18n } from '@affine/i18n';
import type {
  AccessRole,
  DirectGrantChange,
  InvitationAction,
  InvitationDays,
  MembershipReview,
} from '@affine/realtime';

import { failedAccess, finalAccess, reviewedAction } from './access-audit';
import { recordAccess } from './access-audit-store';
import type { AccessContext, AccessSession } from './access-session';
import type { ChatSelection } from './ai-conversation-state';
import { plainText } from './ai-schema';
import type { Preferences } from './core-editor-preferences';
import { copyFields, type CopyProposal } from './cross-workspace-review';
import { PluginError } from './errors';
import type { Host } from './host';
import { currentLanguage } from './i18n';
import type { InlinePreview } from './inline-objects';
import { abortable, Lifetime } from './lifetime';
import {
  nativeActionFields,
  type NativeActionProposal,
  nativeActionQuestion,
} from './native-action-review';
import type { EmbedPreview } from './native-embed-types';
import {
  transferFields,
  type TransferProposal,
  transferQuestion,
} from './native-transfer-review';
import {
  approvalFields,
  type ApprovalProposal,
  approvalQuestion,
} from './record-approvals-review';
import {
  archiveFields,
  archiveQuestion,
  type RecordArchiveProposal,
} from './record-archives-review';
import {
  literal,
  recordBulkFields,
  type RecordBulkProposal,
  recordBulkQuestion,
} from './record-bulk-review';
import {
  connectionFields,
  connectionQuestion,
  type RecordConnectionProposal,
} from './record-connections-review';
import {
  deliveryFields,
  type DeliveryProposal,
  deliveryQuestion,
} from './record-delivery-review';
import {
  edgeFields,
  edgeQuestion,
  type RecordEdgeProposal,
} from './record-edge-review';
import type { RecordPolicyProposal } from './record-enrollment';
import { jobFields, type JobProposal, jobQuestion } from './record-jobs-review';
import {
  migrationFields,
  type MigrationProposal,
  migrationQuestion,
} from './record-migrations-review';
import { recordPolicyFields } from './record-review';
import {
  type RecordSubmissionProposal,
  submissionFields,
  submissionQuestion,
} from './record-submission-review';
import {
  type RecordSyncProposal,
  syncFields,
  syncQuestion,
} from './record-sync-review';
import {
  recordViewFields,
  type RecordViewProposal,
  recordViewQuestion,
} from './record-view-review';
import {
  storageFields,
  type StorageProposal,
  storageQuestion,
} from './storage-archives-review';
import { type DecisionField, ui } from './ui';

type Identity = { id: string; name: string };
export type LinkMode = 'page' | 'edgeless';
type Rights = { role: AccessRole; allowed: string[] };
type MemberRole = 'admin' | 'collaborator';
export type TemplateReview = {
  page: Identity | null | 'unavailable';
  journal: Identity | null | 'unavailable';
  enabled: boolean;
};
export type Proposal =
  | { kind: 'record-discard'; token: string; createdAt: number }
  | DeliveryProposal
  | JobProposal
  | ApprovalProposal
  | RecordConnectionProposal
  | RecordSyncProposal
  | MigrationProposal
  | RecordPolicyProposal
  | {
      kind: 'record-persist';
      fields: string[];
      type: string;
      count: number;
      origin: string;
      expiresAt: number;
    }
  | StorageProposal
  | RecordArchiveProposal
  | {
      kind: 'record-remove';
      type: string;
      id: string;
      revision: string;
      values: RecordBulkProposal['rows'][number]['before'];
      local: boolean;
    }
  | RecordBulkProposal
  | RecordViewProposal
  | RecordEdgeProposal
  | RecordSubmissionProposal
  | { kind: 'remember-directory'; previous: string | null; name: string }
  | { kind: 'ai-conversation'; messages: ChatSelection['messages'] }
  | NativeActionProposal
  | {
      kind: 'system-shortcut';
      command: Identity;
      before: string | null;
      after: string;
    }
  | { kind: 'readwise-import' }
  | {
      kind: 'sync-retry';
      target: 'workspace' | 'local' | 'note';
      note?: Identity;
    }
  | {
      kind: 'layout-close';
      target: 'tab' | 'pane';
      tab: number;
      views: (Identity & { position: number })[];
    }
  | TransferProposal
  | CopyProposal
  | {
      kind: 'inline-object';
      doc: { id: string; title: string; trashedAt?: never };
      blockId: string;
      offset: number;
      excerpt: { before: string; after: string };
      before: InlinePreview | null;
      after: InlinePreview;
    }
  | {
      kind: 'copy-selection';
      doc: { id: string; title: string; trashedAt?: never };
      ids: string[];
      excerpt: string;
      files: (Identity & { size: number })[];
      references: (Identity & { blockIds: string[] })[];
      links: string[];
    }
  | {
      kind: 'canvas-export';
      doc: { id: string; title: string; trashedAt?: never };
      action?: string;
      format: 'png' | 'pdf' | 'svg';
      ids?: string[];
      bounds?: number[];
    }
  | {
      kind: 'move-block';
      doc: { id: string; title: string; trashedAt?: never };
      target: Identity;
      blockId: string;
      count: number;
      excerpt: string;
    }
  | {
      kind: 'native-embed';
      doc: { id: string; title: string; trashedAt?: never };
      location: string;
      before: EmbedPreview | null;
      after: EmbedPreview;
    }
  | {
      kind: 'find-replace';
      doc: { id: string; title: string; trashedAt?: never };
      blockId: string;
      before: string;
      after: string;
      excerpt: { before: string; after: string };
      index: number;
      total: number;
    }
  | {
      kind: 'editor-preference';
      setting: keyof Preferences;
      before: Preferences[keyof Preferences];
      after: Preferences[keyof Preferences];
      profile: Identity | null;
      scope: 'account' | 'device';
    }
  | { kind: 'template-defaults'; before: TemplateReview; after: TemplateReview }
  | {
      kind: 'mention';
      doc: { id: string; title: string; trashedAt?: never };
      recipient: Identity;
      replaced?: Identity;
      others: Identity[];
      thread: { id: string; author: Identity } | null;
      published: boolean;
      blockId: string | null;
      excerpt: { before: string; after: string };
    }
  | {
      kind: 'restore-history';
      doc: { id: string; title: string; trashedAt?: never };
      timestamp: number;
      title: string;
      author: Identity | null;
      published: boolean;
    }
  | {
      kind: 'membership';
      action: 'invite' | 'approve' | 'dismiss' | 'remove' | 'role';
      recipient: Identity | null;
      email: string | null;
      state: NonNullable<MembershipReview['target']>['state'] | null;
      current: MemberRole | null;
      proposed: MemberRole | null;
      origin: string;
    }
  | {
      kind: 'invitation-link';
      action: InvitationAction;
      days: InvitationDays | null;
      expiresAt: number | null;
      origin: string;
    }
  | {
      kind: 'document-grant';
      action: DirectGrantChange['action'];
      doc: { id: string; title: string; trashedAt?: number };
      recipient: Identity & {
        member: boolean;
        available: boolean;
        direct: AccessRole | null;
        effective: Rights;
      };
      ifReactivated: Rights | null;
      role: AccessRole | null;
      proposed: Rights;
    }
  | {
      kind: 'permanent-deletion';
      doc: { id: string; title: string; trashedAt: number };
    }
  | {
      kind: 'publish' | 'change-mode' | 'copy-link' | 'revoke-link';
      doc: { id: string; title: string; trashedAt?: number };
      url: string;
      current: LinkMode | null;
      mode?: LinkMode;
    };
type Change = Proposal & {
  workspace: Identity;
  plugin: Identity;
  account?: Identity;
  signal: AbortSignal;
};
export type ConfirmChange = (change: Change) => Promise<boolean>;

// Keep identifiers visible in full on their own line. The decision view
// isolates bidirectional text and renders labels as text, never markup.
const identity = (label: string, { name, id }: Identity) => ({
  label,
  value: plainText(name, 180),
  id: plainText(id, id.length + 1),
});

function question(change: Change) {
  switch (change.kind) {
    case 'ai-conversation':
      return {
        title: I18n['com.affine.plugins.conversation-review'](),
        confirmLabel: I18n['com.affine.plugins.conversation-share'](),
        message: I18n['com.affine.plugins.conversation-detail'](),
      };
    case 'native-action':
      return nativeActionQuestion(change);
    case 'storage-archive':
    case 'storage-restore':
      return storageQuestion(change);
    case 'record-archive':
    case 'record-import-files':
      return archiveQuestion(change);
    case 'record-edge':
      return edgeQuestion(change);
    case 'record-submission':
      return submissionQuestion(change);
    case 'record-view':
      return recordViewQuestion(change);
    case 'record-delivery':
    case 'record-follow':
      return deliveryQuestion(change);
    case 'record-job':
      return jobQuestion(change);
    case 'record-approval':
      return approvalQuestion(change);
    case 'record-connection':
      return connectionQuestion(change);
    case 'record-sync':
      return syncQuestion();
    case 'record-migration':
      return migrationQuestion(change);
    case 'record-persist':
      return {
        title: I18n['com.affine.plugins.confirm.record-persist-title'](),
        message: I18n['com.affine.plugins.confirm.record-persist-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.record-persist-apply'](),
      };
    case 'record-discard':
      return {
        title: I18n['com.affine.plugins.confirm.record-discard-title'](),
        message: I18n['com.affine.plugins.confirm.record-discard-detail'](),
        confirmLabel: I18n['com.affine.plugins.confirm.record-discard-apply'](),
      };
    case 'record-remove':
      return {
        title: I18n['com.affine.plugins.confirm.record-remove-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.record-remove-apply'](),
        message: change.local
          ? I18n['com.affine.plugins.confirm.record-remove-local']()
          : I18n['com.affine.plugins.confirm.record-remove-detail'](),
      };
    case 'record-bulk':
      return recordBulkQuestion(change);
    case 'record-access':
      return {
        title: I18n['com.affine.plugins.confirm.record-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.record-confirm'](),
        message: I18n['com.affine.plugins.confirm.record-detail'](),
      };
    case 'remember-directory':
      return {
        title: I18n['com.affine.plugins.confirm.directory-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.directory-allow'](),
        message: I18n['com.affine.plugins.confirm.directory-message'](),
      };
    case 'system-shortcut':
      return {
        title: I18n['com.affine.plugins.confirm.shortcut-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.shortcut-allow'](),
        message: I18n['com.affine.plugins.confirm.shortcut-detail'](),
      };
    case 'readwise-import':
      return {
        title: I18n['com.affine.plugins.confirm.integration-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.integration-action'](),
        message: I18n['com.affine.plugins.confirm.integration-message'](),
      };
    case 'sync-retry':
      return {
        title: I18n['com.affine.plugins.confirm.sync-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.sync-retry'](),
        message:
          change.target === 'workspace'
            ? I18n['com.affine.plugins.confirm.sync-workspace']()
            : change.target === 'local'
              ? I18n['com.affine.plugins.confirm.sync-local']()
              : I18n['com.affine.plugins.confirm.sync-note'](),
      };
    case 'layout-close':
      return {
        title:
          change.target === 'tab'
            ? I18n['com.affine.plugins.confirm.layout-tab']()
            : I18n['com.affine.plugins.confirm.layout-pane'](),
        confirmLabel: I18n['com.affine.plugins.confirm.layout-close'](),
        message: I18n['com.affine.plugins.confirm.layout-effect'](),
      };
    case 'copy-request':
      return {
        title: I18n['com.affine.plugins.scope.copy-title'](),
        confirmLabel: I18n['com.affine.plugins.scope.copy-button'](),
        message: I18n['com.affine.plugins.scope.copy-effect'](),
      };
    case 'native-export':
    case 'native-import':
      return transferQuestion(change);
    case 'editor-preference':
      return {
        title: I18n['com.affine.plugins.confirm.editor-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.editor-save'](),
        message: [
          change.scope === 'account'
            ? I18n['com.affine.plugins.confirm.editor-account']()
            : I18n['com.affine.plugins.confirm.editor-device'](),
          ...(change.setting === 'edgelessDefaultTheme'
            ? [I18n['com.affine.plugins.confirm.editor-board-effect']()]
            : []),
          ...(change.setting === 'fullWidthLayout'
            ? [I18n['com.affine.plugins.confirm.editor-width-effect']()]
            : []),
        ].join(' '),
      };
    case 'template-defaults':
      return {
        title: I18n['com.affine.plugins.confirm.template-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.template-action'](),
        message: I18n['com.affine.plugins.confirm.template-message'](),
      };
    case 'inline-object':
      return {
        title: change.before
          ? I18n['com.affine.plugins.confirm.inline-change']()
          : I18n['com.affine.plugins.confirm.inline-add'](),
        confirmLabel: I18n['com.affine.plugins.confirm.inline-save'](),
        message: change.after.url
          ? I18n['com.affine.plugins.confirm.inline-website']()
          : I18n['com.affine.plugins.confirm.inline-effect'](),
      };
    case 'copy-selection':
      return {
        title: I18n['com.affine.plugins.confirm.clipboard-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.clipboard-action'](),
        message: I18n['com.affine.plugins.confirm.clipboard-effect'](),
      };
    case 'canvas-export':
      return {
        title: change.action
          ? I18n['com.affine.plugins.confirm.board-title']()
          : I18n['com.affine.plugins.confirm.board-render-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.board-action'](),
        message: change.action
          ? I18n['com.affine.plugins.confirm.board-effect']()
          : I18n['com.affine.plugins.confirm.board-render-effect'](),
      };
    case 'move-block':
      return {
        title: I18n['com.affine.plugins.confirm.move-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.move-action'](),
        message: I18n['com.affine.plugins.confirm.move-effect'](),
      };
    case 'native-embed':
      return {
        title: change.before
          ? I18n['com.affine.plugins.confirm.embed-update']()
          : I18n['com.affine.plugins.confirm.embed-title'](),
        confirmLabel: change.before
          ? I18n['com.affine.plugins.confirm.embed-save']()
          : I18n['com.affine.plugins.confirm.embed-add'](),
        message: change.after.target
          ? I18n['com.affine.plugins.confirm.embed-note']()
          : change.after.url
            ? I18n['com.affine.plugins.confirm.embed-site']()
            : I18n['com.affine.plugins.confirm.embed-html'](),
      };
    case 'find-replace':
      return {
        title: I18n['com.affine.plugins.confirm.find-title'](),
        confirmLabel: change.after
          ? I18n['com.affine.plugins.confirm.find-change']()
          : I18n['com.affine.plugins.confirm.find-remove'](),
        message: I18n['com.affine.plugins.confirm.find-effect'](),
      };
    case 'mention':
      return {
        title: change.replaced
          ? I18n['com.affine.plugins.confirm.mention-update']()
          : change.blockId
            ? I18n['com.affine.plugins.confirm.mention-note']()
            : change.thread
              ? I18n['com.affine.plugins.confirm.mention-reply']()
              : I18n['com.affine.plugins.confirm.mention-comment'](),
        confirmLabel: change.replaced
          ? I18n['com.affine.plugins.confirm.mention-replace']()
          : change.blockId
            ? I18n['com.affine.plugins.confirm.mention-action']()
            : I18n['com.affine.plugins.confirm.mention-post'](),
        message: [
          ...(change.published
            ? [I18n['com.affine.plugins.confirm.mention-public']()]
            : []),
          change.replaced
            ? I18n['com.affine.plugins.confirm.mention-update-effect']()
            : I18n['com.affine.plugins.confirm.mention-message'](),
        ].join(' '),
      };
    case 'restore-history':
      return {
        title: I18n['com.affine.plugins.confirm.history-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.history-action'](),
        message: [
          ...(change.published
            ? [I18n['com.affine.plugins.confirm.history-public']()]
            : []),
          I18n['com.affine.plugins.confirm.history-message'](),
        ].join(' '),
      };
    case 'membership':
      switch (change.action) {
        case 'invite':
          return {
            title: I18n['com.affine.plugins.confirm.member-invite-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.member-invite'](),
            message: I18n['com.affine.plugins.confirm.member-invite-message'](),
          };
        case 'approve':
          return {
            title: I18n['com.affine.plugins.confirm.member-approve-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.member-approve'](),
            message:
              I18n['com.affine.plugins.confirm.member-approve-message'](),
          };
        case 'dismiss':
          return change.state === 'waiting_review'
            ? {
                title:
                  I18n['com.affine.plugins.confirm.member-decline-title'](),
                confirmLabel:
                  I18n['com.affine.plugins.confirm.member-decline'](),
                message:
                  I18n['com.affine.plugins.confirm.member-decline-message'](),
              }
            : {
                title: I18n['com.affine.plugins.confirm.member-cancel-title'](),
                confirmLabel:
                  I18n['com.affine.plugins.confirm.member-cancel'](),
                message:
                  I18n['com.affine.plugins.confirm.member-cancel-message'](),
              };
        case 'remove':
          return {
            title: I18n['com.affine.plugins.confirm.member-remove-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.member-remove'](),
            message: I18n['com.affine.plugins.confirm.member-remove-message'](),
          };
        case 'role':
          return {
            title: I18n['com.affine.plugins.confirm.member-role-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.member-role'](),
            message:
              change.proposed === 'admin'
                ? I18n['com.affine.plugins.confirm.member-promote-message']()
                : I18n['com.affine.plugins.confirm.member-demote-message'](),
          };
      }
      throw new PluginError('invalid', 'Unknown membership change');
    case 'invitation-link':
      switch (change.action) {
        case 'generate':
          return {
            title: I18n['com.affine.plugins.confirm.invite-generate-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.invite-generate'](),
            message: I18n['com.affine.plugins.confirm.invite-use'](),
          };
        case 'renew':
          return {
            title: I18n['com.affine.plugins.confirm.invite-renew-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.invite-renew'](),
            message:
              I18n['com.affine.plugins.confirm.invite-renew-message']() +
              ' ' +
              I18n['com.affine.plugins.confirm.invite-use'](),
          };
        case 'copy':
          return {
            title: I18n['com.affine.plugins.confirm.invite-copy-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.invite-copy'](),
            message:
              I18n['com.affine.plugins.confirm.invite-copy-message']() +
              ' ' +
              I18n['com.affine.plugins.confirm.invite-use'](),
          };
        case 'revoke':
          return {
            title: I18n['com.affine.plugins.confirm.invite-revoke-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.invite-revoke'](),
            message: I18n['com.affine.plugins.confirm.invite-revoke-message'](),
          };
      }
      throw new PluginError('invalid', 'Unknown invitation change');
    case 'document-grant':
      switch (change.action) {
        case 'grant':
          return {
            title: I18n['com.affine.plugins.confirm.grant-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.grant'](),
            message: I18n['com.affine.plugins.confirm.grant-message'](),
          };
        case 'change':
          return {
            title: I18n['com.affine.plugins.confirm.grant-change-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.grant-change'](),
            message: I18n['com.affine.plugins.confirm.grant-change-message'](),
          };
        case 'revoke':
          return {
            title: I18n['com.affine.plugins.confirm.grant-revoke-title'](),
            confirmLabel: I18n['com.affine.plugins.confirm.grant-revoke'](),
            message: change.ifReactivated
              ? I18n['com.affine.plugins.confirm.inactive-revoke']()
              : change.proposed.allowed.some(
                    key => !change.recipient.effective.allowed.includes(key)
                  )
                ? I18n['com.affine.plugins.confirm.gain-access']()
                : I18n['com.affine.plugins.confirm.grant-revoke-message'](),
          };
      }
      throw new PluginError('invalid', 'Unknown access change');
    case 'permanent-deletion':
      return {
        title: I18n['com.affine.plugins.confirm.delete-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.delete'](),
        message: change.account
          ? I18n['com.affine.plugins.confirm.delete-shared']()
          : I18n['com.affine.plugins.confirm.delete-local'](),
      };
    case 'publish':
      return {
        title: I18n['com.affine.plugins.confirm.publish-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.publish'](),
        message: I18n['com.affine.plugins.confirm.publish-message'](),
      };
    case 'change-mode':
      return {
        title: I18n['com.affine.plugins.confirm.change-mode-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.change-mode'](),
        message: I18n['com.affine.plugins.confirm.change-mode-message'](),
      };
    case 'copy-link':
      return {
        title: I18n['com.affine.plugins.confirm.copy-link-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.copy-link'](),
        message: I18n['com.affine.plugins.confirm.copy-link-message'](),
      };
    case 'revoke-link':
      return {
        title: I18n['com.affine.plugins.confirm.revoke-link-title'](),
        confirmLabel: I18n['com.affine.plugins.confirm.revoke-link'](),
        message: I18n['com.affine.plugins.confirm.revoke-link-message'](),
      };
  }
}

function roleName(role: AccessRole | null) {
  switch (role) {
    case 'none':
      return I18n['com.affine.plugins.confirm.role-none']();
    case 'external':
      return I18n['com.affine.plugins.confirm.role-external']();
    case 'reader':
      return I18n['com.affine.plugins.confirm.role-reader']();
    case 'commenter':
      return I18n['com.affine.plugins.confirm.role-commenter']();
    case 'editor':
      return I18n['com.affine.plugins.confirm.role-editor']();
    case 'manager':
      return I18n['com.affine.plugins.confirm.role-manager']();
    case 'owner':
      return I18n['com.affine.plugins.confirm.role-owner']();
    case null:
      return I18n['com.affine.plugins.confirm.role-unset']();
  }
}

function rightsDescription({ role, allowed }: Rights) {
  const summary =
    allowed.includes('manageGrants') && allowed.includes('delete')
      ? I18n['com.affine.plugins.confirm.manage-note']()
      : allowed.includes('edit')
        ? I18n['com.affine.plugins.confirm.edit-note']()
        : allowed.includes('comment')
          ? I18n['com.affine.plugins.confirm.comment-note']()
          : allowed.includes('read')
            ? I18n['com.affine.plugins.confirm.read-note']()
            : '';
  return [roleName(role), summary].filter(Boolean).join(' · ');
}

function viewName(mode: LinkMode) {
  return mode === 'page' ? I18n.Page() : I18n.Edgeless();
}

type EditorReview = Extract<Proposal, { kind: 'editor-preference' }>;
function preferenceReview(change: EditorReview): DecisionField[] {
  const names: Record<keyof Preferences, () => string> = {
    displayAddIconOption: I18n['com.affine.plugins.confirm.editor-icons'],
    displayDocInfo: I18n['com.affine.plugins.confirm.editor-info'],
    displayBiDirectionalLink:
      I18n['com.affine.plugins.confirm.editor-backlinks'],
    fullWidthLayout: I18n['com.affine.plugins.confirm.editor-wide'],
    codeBlockLineNumbers: I18n['com.affine.plugins.confirm.editor-lines'],
    edgelessDefaultTheme: I18n['com.affine.plugins.confirm.editor-theme'],
    fontFamily:
      I18n['com.affine.settings.editorSettings.general.font-family.title'],
    fontSize: I18n['com.affine.plugins.confirm.editor-size'],
  };
  const labels: Record<
    Extract<Preferences[keyof Preferences], string>,
    () => string
  > = {
    Sans: I18n['com.affine.plugins.confirm.editor-sans'],
    Serif: I18n['com.affine.appearanceSettings.fontStyle.serif'],
    Mono: I18n['com.affine.plugins.confirm.editor-mono'],
    Custom:
      I18n[
        'com.affine.settings.editorSettings.general.font-family.custom.title'
      ],
    dark: I18n['com.affine.plugins.confirm.editor-dark'],
    light: I18n['com.affine.plugins.confirm.editor-light'],
    auto: I18n['com.affine.plugins.confirm.editor-auto'],
    specified: I18n['com.affine.plugins.confirm.editor-specified'],
  };
  function choice(value: EditorReview['before']) {
    if (typeof value === 'number')
      return new Intl.NumberFormat(currentLanguage()).format(value);
    if (typeof value === 'string') return labels[value]();
    return value
      ? I18n['com.affine.plugins.confirm.template-on']()
      : I18n['com.affine.plugins.confirm.template-off']();
  }
  return [
    {
      label: I18n['com.affine.plugins.confirm.editor-setting'](),
      value: names[change.setting](),
    },
    {
      label: I18n['com.affine.plugins.confirm.editor-before'](),
      value: choice(change.before),
    },
    {
      label: I18n['com.affine.plugins.confirm.editor-after'](),
      value: choice(change.after),
    },
    ...(change.profile
      ? [
          identity(
            I18n['com.affine.plugins.confirm.editor-profile'](),
            change.profile
          ),
        ]
      : []),
  ];
}

async function confirmInHost(
  change: Change,
  privateValue?: () => string | undefined
) {
  const { plugin, workspace, account, signal } = change;
  const lifetime = new Lifetime();
  try {
    const fields: DecisionField[] = [];
    const scope = identity(
      I18n['com.affine.plugins.confirm.workspace'](),
      workspace
    );
    if (change.kind === 'ai-conversation') {
      fields.push(
        ...change.messages.map(item => ({
          label:
            item.role === 'user'
              ? I18n['com.affine.plugins.conversation-user']()
              : I18n['com.affine.plugins.conversation-assistant'](),
          value: item.text,
        })),
        scope
      );
    } else if (change.kind === 'copy-request') {
      fields.push(...copyFields(change));
    } else if (change.kind === 'native-action') {
      fields.push(...nativeActionFields(change), scope);
    } else if (
      change.kind === 'storage-archive' ||
      change.kind === 'storage-restore'
    ) {
      fields.push(scope, ...storageFields(change));
    } else if (
      change.kind === 'record-archive' ||
      change.kind === 'record-import-files'
    ) {
      fields.push(scope, ...archiveFields(change));
    } else if (change.kind === 'record-edge') {
      fields.push(scope, ...edgeFields(change));
    } else if (change.kind === 'record-submission') {
      fields.push(scope, ...submissionFields(change, privateValue));
    } else if (change.kind === 'record-view') {
      fields.push(scope, ...recordViewFields(change));
    } else if (
      change.kind === 'record-delivery' ||
      change.kind === 'record-follow'
    ) {
      fields.push(scope, ...deliveryFields(change));
    } else if (change.kind === 'record-job') {
      fields.push(scope, ...jobFields(change));
    } else if (change.kind === 'record-approval') {
      fields.push(scope, ...approvalFields(change));
    } else if (change.kind === 'record-connection') {
      fields.push(scope, ...connectionFields(change));
    } else if (change.kind === 'record-sync') {
      fields.push(scope, ...syncFields(change));
    } else if (change.kind === 'record-migration') {
      fields.push(scope, ...migrationFields(change));
    } else if (change.kind === 'record-persist') {
      fields.push(
        scope,
        {
          label: I18n['com.affine.plugins.confirm.server'](),
          value: change.origin,
        },
        {
          label: I18n['com.affine.plugins.confirm.record-persist-fields'](),
          value: change.fields.join(', '),
          id: change.type,
        },
        {
          label: I18n['com.affine.plugins.confirm.record-persist-count'](),
          value: new Intl.NumberFormat(currentLanguage()).format(change.count),
        },
        {
          label: I18n['com.affine.plugins.scope.expires'](),
          value: new Date(change.expiresAt).toLocaleString(currentLanguage()),
        }
      );
    } else if (change.kind === 'record-discard') {
      fields.push(scope, {
        label: I18n['com.affine.plugins.permission.name.records-drafts'](),
        value: new Date(change.createdAt).toLocaleString(),
        id: change.token,
      });
    } else if (change.kind === 'record-remove') {
      fields.push(
        {
          label: I18n['com.affine.plugins.confirm.record-row'](),
          value: change.type,
          id: change.id,
        },
        {
          label: I18n['com.affine.plugins.confirm.record-remove-revision'](),
          value: change.revision,
        },
        {
          label: I18n['com.affine.plugins.isolated.before'](),
          value: literal(change.values),
        }
      );
    } else if (change.kind === 'record-bulk') {
      fields.push(scope, ...recordBulkFields(change));
    } else if (change.kind === 'record-access') {
      fields.push(scope, ...recordPolicyFields(change));
    } else if (change.kind === 'remember-directory') {
      if (change.previous)
        fields.push({
          label: I18n['com.affine.plugins.confirm.directory-before'](),
          value: change.previous,
        });
      fields.push(
        {
          label: I18n['com.affine.plugins.confirm.directory-after'](),
          value: change.name,
        },
        scope
      );
    } else if (change.kind === 'system-shortcut') {
      fields.push(
        identity(
          I18n['com.affine.plugins.confirm.shortcut-action'](),
          change.command
        )
      );
      if (change.before)
        fields.push({
          label: I18n['com.affine.plugins.confirm.editor-before'](),
          value: change.before,
        });
      fields.push(
        {
          label: I18n['com.affine.plugins.confirm.editor-after'](),
          value: change.after,
        },
        scope
      );
    } else if (change.kind === 'readwise-import') {
      fields.push(scope);
    } else if (change.kind === 'sync-retry') {
      if (change.note)
        fields.push(
          identity(I18n['com.affine.plugins.confirm.doc'](), change.note)
        );
      fields.push(scope);
    } else if (change.kind === 'layout-close') {
      fields.push(
        ...change.views.map(view =>
          identity(
            I18n['com.affine.plugins.confirm.layout-view']() +
              ' ' +
              change.tab +
              ' / ' +
              view.position,
            view
          )
        ),
        scope
      );
    } else if (
      change.kind === 'native-export' ||
      change.kind === 'native-import'
    ) {
      fields.push(...transferFields(change), scope);
    } else if (change.kind === 'editor-preference') {
      fields.push(...preferenceReview(change), scope);
    } else if (change.kind === 'template-defaults') {
      const setting = (label: string, value: TemplateReview['page']) =>
        value && value !== 'unavailable'
          ? identity(label, value)
          : {
              label,
              value: value
                ? I18n['com.affine.plugins.confirm.template-hidden']()
                : I18n['com.affine.plugins.confirm.template-none'](),
            };
      const auto = (label: string, enabled: boolean) => ({
        label,
        value: enabled
          ? I18n['com.affine.plugins.confirm.template-on']()
          : I18n['com.affine.plugins.confirm.template-off'](),
      });
      fields.push(
        setting(
          I18n['com.affine.plugins.confirm.template-now-page'](),
          change.before.page
        ),
        setting(
          I18n['com.affine.plugins.confirm.template-next-page'](),
          change.after.page
        ),
        setting(
          I18n['com.affine.plugins.confirm.template-now-journal'](),
          change.before.journal
        ),
        setting(
          I18n['com.affine.plugins.confirm.template-next-journal'](),
          change.after.journal
        ),
        auto(
          I18n['com.affine.plugins.confirm.template-now-auto'](),
          change.before.enabled
        ),
        auto(
          I18n['com.affine.plugins.confirm.template-next-auto'](),
          change.after.enabled
        ),
        scope
      );
    } else if (change.kind === 'membership') {
      const role = (value: MemberRole) =>
        value === 'admin'
          ? I18n['com.affine.plugins.confirm.member-admin']()
          : I18n['com.affine.plugins.confirm.member-collaborator']();
      if (change.email)
        fields.push({
          label: I18n['com.affine.plugins.confirm.member-email'](),
          value: change.email,
        });
      if (change.recipient)
        fields.push(
          identity(
            I18n['com.affine.plugins.confirm.member-person'](),
            change.recipient
          )
        );
      if (change.state === 'active' && change.current)
        fields.push({
          label: I18n['com.affine.plugins.confirm.member-before'](),
          value: role(change.current),
        });
      if (change.proposed)
        fields.push({
          label: I18n['com.affine.plugins.confirm.member-after'](),
          value: role(change.proposed),
        });
      fields.push(scope, {
        label: I18n['com.affine.plugins.confirm.server'](),
        value: change.origin,
      });
    } else if (change.kind === 'invitation-link') {
      fields.push(scope, {
        label: I18n['com.affine.plugins.confirm.server'](),
        value: change.origin,
      });
      if (change.expiresAt !== null)
        fields.push({
          label: I18n['com.affine.plugins.confirm.invite-expires'](),
          value: new Intl.DateTimeFormat(currentLanguage(), {
            dateStyle: 'medium',
            timeStyle: 'long',
          }).format(change.expiresAt),
        });
      if (change.days !== null)
        fields.push({
          label: I18n['com.affine.plugins.confirm.invite-lifetime'](),
          value: new Intl.NumberFormat(currentLanguage(), {
            style: 'unit',
            unit: 'day',
            unitDisplay: 'long',
          }).format(change.days),
        });
    } else {
      const { doc } = change;
      fields.push(
        identity(I18n['com.affine.plugins.confirm.doc'](), {
          name: doc.title,
          id: doc.id,
        })
      );
      if (doc.trashedAt !== undefined) {
        fields.push({
          label: I18n['com.affine.plugins.confirm.trashed'](),
          value: new Intl.DateTimeFormat(currentLanguage(), {
            dateStyle: 'medium',
            timeStyle: 'medium',
          }).format(doc.trashedAt),
        });
      }
      if (change.kind === 'inline-object') {
        const name = (item: InlinePreview) =>
          item.kind === 'reference'
            ? I18n['com.affine.plugins.confirm.inline-reference']()
            : item.kind === 'formula'
              ? I18n['com.affine.plugins.confirm.inline-formula']()
              : I18n['com.affine.plugins.confirm.inline-footnote']();
        fields.push(
          {
            label: I18n['com.affine.plugins.confirm.embed-location'](),
            value: change.blockId,
          },
          {
            label:
              I18n['com.affine.plugins.confirm.inline-position']() +
              ' · ' +
              new Intl.NumberFormat(currentLanguage()).format(change.offset),
            value: { ...change.excerpt, match: name(change.after) },
          }
        );
        const inline = (stage: string, item: InlinePreview) => {
          const label =
            stage + ' · ' + name(item) + (item.mode ? ' · ' + item.mode : '');
          const target = item.target ?? item.file;
          if (target) fields.push(identity(label, target));
          else fields.push({ label, value: item.latex ?? item.url ?? '' });
          if (item.blockId)
            fields.push({
              label: I18n['com.affine.plugins.confirm.embed-location'](),
              value: item.blockId,
            });
          if (item.label)
            fields.push({
              label: I18n['com.affine.plugins.confirm.inline-label'](),
              value: item.label,
            });
        };
        if (change.before)
          inline(
            I18n['com.affine.plugins.confirm.embed-current'](),
            change.before
          );
        inline(I18n['com.affine.plugins.confirm.embed-next'](), change.after);
      } else if (change.kind === 'copy-selection') {
        fields.push(
          {
            label: I18n['com.affine.plugins.confirm.move-blocks'](),
            value: new Intl.NumberFormat(currentLanguage()).format(
              change.ids.length
            ),
            id: change.ids.join(' · '),
          },
          {
            label: I18n['com.affine.plugins.confirm.find-context'](),
            value: plainText(change.excerpt, 512) || '—',
          }
        );
        const bytes = new Intl.NumberFormat(currentLanguage(), {
          style: 'unit',
          unit: 'byte',
          unitDisplay: 'short',
        });
        for (const file of change.files)
          fields.push(
            identity(
              I18n['com.affine.plugins.confirm.clipboard-files']() +
                ' · ' +
                bytes.format(file.size),
              file
            )
          );
        for (const note of change.references) {
          fields.push(
            identity(
              I18n['com.affine.plugins.confirm.clipboard-references'](),
              note
            )
          );
          if (note.blockIds.length)
            fields.push({
              label: I18n['com.affine.plugins.confirm.embed-location'](),
              value: note.blockIds.join(' · '),
            });
        }
        const count = new Intl.NumberFormat(currentLanguage());
        for (const [index, link] of change.links.entries())
          fields.push({
            label:
              I18n['com.affine.plugins.confirm.clipboard-links']() +
              ' · ' +
              count.format(index + 1) +
              '/' +
              count.format(change.links.length),
            value: link,
          });
      } else if (change.kind === 'canvas-export') {
        if (change.action)
          fields.push({
            label: I18n['com.affine.plugins.confirm.board-command'](),
            value: plainText(change.action, 100),
          });
        fields.push({
          label: I18n['com.affine.plugins.confirm.board-format'](),
          value: change.format.toUpperCase(),
        });
        if (change.ids)
          fields.push({
            label: change.action
              ? I18n['com.affine.plugins.confirm.board-items']()
              : I18n['com.affine.plugins.confirm.board-render-items'](),
            value: new Intl.NumberFormat(currentLanguage()).format(
              change.ids.length
            ),
            id: change.ids.join(' · '),
          });
        if (change.bounds || !change.ids)
          fields.push({
            label: I18n['com.affine.plugins.confirm.board-area'](),
            value: change.bounds
              ? JSON.stringify(change.bounds)
              : I18n['com.affine.plugins.confirm.board-whole'](),
          });
      } else if (change.kind === 'move-block') {
        fields.push(
          identity(
            I18n['com.affine.plugins.confirm.move-target'](),
            change.target
          ),
          {
            label: I18n['com.affine.plugins.confirm.move-blocks'](),
            value: new Intl.NumberFormat(currentLanguage()).format(
              change.count
            ),
            id: change.blockId,
          },
          {
            label: I18n['com.affine.plugins.confirm.find-context'](),
            value: plainText(change.excerpt, 256) || '—',
          }
        );
      } else if (change.kind === 'native-embed') {
        fields.push({
          label: I18n['com.affine.plugins.confirm.embed-location'](),
          value: change.location,
        });
        const embed = (label: string, preview: EmbedPreview) => {
          const type =
            preview.kind + (preview.style ? ' · ' + preview.style : '');
          if (preview.target) fields.push(identity(label, preview.target));
          else
            fields.push({
              label: label + ' · ' + type,
              value: preview.url ?? preview.html ?? '',
            });
          fields.push({
            label: I18n['com.affine.plugins.confirm.embed-caption'](),
            value: preview.caption || '—',
          });
        };
        if (change.before)
          embed(
            I18n['com.affine.plugins.confirm.embed-current'](),
            change.before
          );
        embed(I18n['com.affine.plugins.confirm.embed-next'](), change.after);
      } else if (change.kind === 'find-replace') {
        const count = new Intl.NumberFormat(currentLanguage());
        fields.push(
          {
            label: I18n['com.affine.plugins.confirm.find-position'](),
            value:
              count.format(change.index + 1) +
              ' / ' +
              count.format(change.total),
            id: change.blockId,
          },
          {
            label: I18n['com.affine.plugins.confirm.find-context'](),
            value: { ...change.excerpt, match: change.before },
          },
          {
            label: I18n['com.affine.plugins.confirm.find-before'](),
            value: JSON.stringify(change.before),
          },
          {
            label: I18n['com.affine.plugins.confirm.find-after'](),
            value: change.after
              ? JSON.stringify(change.after)
              : I18n['com.affine.plugins.confirm.find-empty'](),
          }
        );
      } else if (change.kind === 'mention') {
        if (change.replaced)
          fields.push(
            identity(
              I18n['com.affine.plugins.confirm.mention-old'](),
              change.replaced
            )
          );
        fields.push(
          identity(
            I18n['com.affine.plugins.confirm.mention-recipient'](),
            change.recipient
          )
        );
        if (change.blockId)
          fields.push({
            label: I18n['com.affine.plugins.confirm.mention-location'](),
            value: change.blockId,
          });
        if (change.thread)
          fields.push(
            identity(I18n['com.affine.plugins.confirm.mention-thread'](), {
              id: change.thread.id,
              name: change.thread.author.name,
            })
          );
        fields.push({
          label: I18n['com.affine.plugins.confirm.mention-text'](),
          value: {
            ...change.excerpt,
            mention:
              plainText(change.recipient.name, 180) || change.recipient.id,
          },
        });
        for (const recipient of change.others)
          fields.push(
            identity(
              I18n['com.affine.plugins.confirm.mention-others'](),
              recipient
            )
          );
      } else if (change.kind === 'restore-history') {
        const author = I18n['com.affine.plugins.confirm.history-author']();
        fields.push(
          {
            label: I18n['com.affine.plugins.confirm.history-date'](),
            value: new Intl.DateTimeFormat(currentLanguage(), {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              second: '2-digit',
              fractionalSecondDigits: 3,
              timeZoneName: 'short',
            }).format(change.timestamp),
          },
          {
            label: I18n['com.affine.plugins.confirm.history-previous-title'](),
            value: plainText(change.title, 180),
          },
          change.author
            ? identity(author, change.author)
            : {
                label: author,
                value: I18n['com.affine.plugins.confirm.history-unknown'](),
              }
        );
      } else if (change.kind === 'document-grant') {
        const { recipient, ifReactivated } = change;
        const label = recipient.available
          ? recipient.member
            ? I18n['com.affine.plugins.confirm.member']()
            : I18n['com.affine.plugins.confirm.outside']()
          : recipient.member
            ? I18n['com.affine.plugins.confirm.inactive-member']()
            : I18n['com.affine.plugins.confirm.inactive-outside']();
        fields.push(
          identity(label, recipient),
          {
            label: I18n['com.affine.plugins.confirm.effective-current'](),
            value: rightsDescription(recipient.effective),
          },
          {
            label: ifReactivated
              ? I18n['com.affine.plugins.confirm.if-reactivated']()
              : I18n['com.affine.plugins.confirm.effective-after'](),
            value: rightsDescription(ifReactivated ?? change.proposed),
          },
          {
            label: I18n['com.affine.plugins.confirm.direct-current'](),
            value: roleName(recipient.direct),
          },
          {
            label: I18n['com.affine.plugins.confirm.direct-after'](),
            value: roleName(change.role),
          }
        );
      } else if (change.kind !== 'permanent-deletion') {
        if (change.current)
          fields.push({
            label: I18n['com.affine.plugins.confirm.current-view'](),
            value: viewName(change.current),
          });
        if (change.mode)
          fields.push({
            label: I18n['com.affine.plugins.confirm.new-view'](),
            value: viewName(change.mode),
          });
        fields.push({
          label: I18n['com.affine.plugins.confirm.public-url'](),
          value: change.url,
        });
      }
      fields.push(scope);
    }
    fields.push(
      ...(account &&
      !(
        change.kind === 'editor-preference' && change.profile?.id === account.id
      )
        ? [identity(I18n['com.affine.plugins.confirm.account'](), account)]
        : []),
      identity(I18n['com.affine.plugins.confirm.plugin'](), plugin)
    );
    return await ui(lifetime, undefined, undefined, undefined, fields).confirm({
      ...question(change),
      danger:
        change.kind !== 'template-defaults' &&
        change.kind !== 'editor-preference',
      signal,
    });
  } finally {
    lifetime.dispose();
  }
}

export const stale = () => new PluginError('stale', 'Review the change again');
const reviewing = new WeakSet<Host>();
const reviewMs = 120000;

/**
 * An approval exists only on this stack, for one immutable proposal. No
 * token or general-purpose way to approve an action reaches a plugin.
 * Re-read authority and compare the target before calling commit once.
 */
export async function confirmedChange<T>(
  { host, entry, recheckScope }: AccessContext,
  session: AccessSession,
  confirm: ConfirmChange = confirmInHost,
  prepare: () => Promise<{
    proposal: Proposal;
    /** Native review only. Never clone this into a question or audit event. */
    privateValue?: () => string | undefined;
    accepted?: () => void;
    authorize: () => Promise<void>;
    commit: () => Promise<T>;
  }>
): Promise<T | 'cancelled'> {
  if (reviewing.has(host))
    throw new PluginError('busy', 'Another change is being reviewed');
  reviewing.add(host);
  const review = new AbortController();
  const signal = AbortSignal.any([session.signal, review.signal]);
  const { workspace, account } = session;
  const plugin = { id: entry.manifest.id, name: entry.manifest.name };
  const audit = recordAccess(host, entry, {
    kind: 'review',
    status: 'started',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { proposal, privateValue, accepted, authorize, commit } =
      await prepare();
    session.validate();
    audit(reviewedAction(proposal));
    // Preparation can load the workspace during a reload. Capture its name
    // when building the prompt and check it again after authorization.
    const name = workspace.docCollection.meta?.name ?? '';
    const start = performance.now();
    timer = setTimeout(() => review.abort(stale()), reviewMs);
    const question: Change = {
      ...structuredClone(proposal),
      signal,
      plugin,
      workspace: { id: workspace.id, name },
      account: account && { id: account.id, name: account.name },
    };
    const approved = await abortable(
      signal,
      confirm === confirmInHost
        ? confirmInHost(question, privateValue)
        : confirm(question)
    );
    session.validate();
    if (approved !== true) {
      audit({ status: 'cancelled' });
      return 'cancelled';
    }
    audit({ status: 'approved', approved: true });
    // Some browsers require clipboard.write during the original gesture.
    // The host can reserve a write here but cannot provide data until commit.
    accepted?.();
    if (recheckScope) await abortable(signal, recheckScope(signal));
    await abortable(signal, authorize());
    if (recheckScope) await abortable(signal, recheckScope(signal));
    session.validate();
    if (
      signal.aborted ||
      performance.now() - start >= reviewMs ||
      (workspace.docCollection.meta?.name ?? '') !== name ||
      session.core.people.me()?.name !== account?.name
    )
      throw stale();
    clearTimeout(timer);
    // Cancellation stops the caller. A dispatched write still owns its save
    // and cleanup, and a late acknowledgement cannot approve another call.
    const result = await abortable(session.signal, commit());
    audit({ status: finalAccess(result) });
    return result;
  } catch (error) {
    audit({ status: failedAccess(error) });
    session.validate();
    throw error;
  } finally {
    clearTimeout(timer);
    review.abort();
    reviewing.delete(host);
  }
}
