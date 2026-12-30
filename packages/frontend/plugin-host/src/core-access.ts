import type {
  CommentEntryQuery,
  DirectGrantChange,
  DocumentGrantReview,
  HistoryMode,
  HistoryReview,
  InvitationAction,
  InvitationDays,
  InvitationReview,
  MembershipRequest,
  MembershipResponse,
  MentionRequest,
  MentionReview,
  PublicLinkAction,
  PublicLinkReview,
  RealtimeRequestInputOf,
  RealtimeRequestName,
  WorkspacePeopleQuery,
} from '@affine/realtime';
import { fileTransferMs } from '@affine/realtime/record-files';
import { migrationReviewMs } from '@affine/realtime/record-migration';

import { generateUrl } from '../../core/src/components/hooks/affine/use-share-url';
import { WorkspaceServerService } from '../../core/src/modules/cloud';
import {
  type WORKSPACE_DIALOG_SCHEMA,
  WorkspaceDialogService,
} from '../../core/src/modules/dialogs';
import { MemberSearchStore } from '../../core/src/modules/permissions/stores/member-search';
import { affineWorkspace } from './affine-workspace';
import { waitForNoteDelivery } from './note-delivery';
import { recordReads, type RecordSave } from './record-read-access';
import type { Workspace } from './workspace';

/** Keep native requests and their wire names on the app side of the host. */
export function coreAccess(source: Workspace) {
  const { scope, id: workspaceId, engine } = affineWorkspace(source);
  const remote = () => {
    const server = scope.get(WorkspaceServerService).server;
    if (!server) {
      throw new Error('No workspace server');
    }
    return server.realtime;
  };
  const serverOrigin = () => {
    const base = scope.get(WorkspaceServerService).server?.baseUrl;
    if (!base || !URL.canParse(base)) return;
    const url = new URL(base);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    return url.origin;
  };
  const delivered = (docId: string, signal: AbortSignal) =>
    waitForNoteDelivery(
      engine.doc.waitForSynced.bind(engine.doc),
      docId,
      engine.usesWorkspaceState ? undefined : workspaceId,
      signal
    );
  function watchAccess(
    topic:
      | 'workspace.access.changed'
      | 'workspace.config.changed'
      | 'workspace.members.changed'
      | 'workspace.records.policy.changed',
    changed: () => void,
    end: () => void,
    connection?: {
      ready: () => void;
      offline: () => void;
      /** Routine uploads invalidate quota without changing membership.
       * Opt-in consumers refresh access before their next delivery. */
      quotaChanged?: () => void;
      /** Keep an offline lease only until the live connection returns. */
      untilReconnect?: boolean;
    }
  ) {
    const service = remote();
    const options = {
      endOnDisconnect: !!connection && !connection.untilReconnect,
    };
    // Ordinary observers invalidate on reconnect. A picker needs both
    // subscriptions live before showing anyone, and ends on disconnect.
    const ready = new Set<string>();
    const observer = (name: string) => ({
      next(event: unknown) {
        if (
          connection &&
          event &&
          typeof event === 'object' &&
          'type' in event &&
          event.type === 'ready'
        ) {
          if (ready.has(name)) {
            if (connection.untilReconnect) changed();
            return;
          }
          ready.add(name);
          if (ready.size === (topic === 'workspace.access.changed' ? 1 : 2))
            connection.ready();
        } else if (
          name === 'workspace.access.changed' &&
          connection?.quotaChanged &&
          event &&
          typeof event === 'object' &&
          'changed' in event &&
          event.changed === true &&
          'reason' in event &&
          event.reason === 'quota-state-changed'
        ) {
          connection.quotaChanged();
        } else changed();
      },
      error: end,
      complete: connection?.offline ?? end,
    });
    const role = service
      .subscribe('workspace.access.changed', { workspaceId }, options)
      .subscribe(observer('workspace.access.changed'));
    // Global search needs the current account's access, never the member list.
    if (topic === 'workspace.access.changed') return () => role.unsubscribe();
    try {
      role.add(
        service
          .subscribe(topic, { workspaceId }, options)
          .subscribe(observer(topic))
      );
    } catch (error) {
      role.unsubscribe();
      throw error;
    }
    return () => role.unsubscribe();
  }
  const protect = recordReads(watchAccess);
  function recordRead<Op extends RealtimeRequestName>(
    name: Op,
    input: RealtimeRequestInputOf<Op>,
    signal: AbortSignal,
    guarded: boolean | RecordSave = true,
    timeoutMs = 10000
  ) {
    const service = remote();
    const request = (pending: AbortSignal) =>
      service.request(name, input, { signal: pending, timeoutMs });
    if (!guarded) return request(signal);
    const account = scope.get(WorkspaceServerService).server?.account$.value
      ?.id;
    return protect(
      service,
      account,
      signal,
      request,
      guarded === true ? undefined : guarded
    );
  }
  return {
    watchAccount(end: () => void) {
      if (source.flavour === 'local') return () => {};
      const binding = scope.get(WorkspaceServerService);
      const server = binding.server;
      const id = server?.account$.value?.id;
      if (!server || !id) {
        end();
        return () => {};
      }
      const account = server.account$.subscribe(value => {
        if (value?.id !== id) end();
      });
      const bound = binding.server$.subscribe(current => {
        if (current !== server) end();
      });
      return () => {
        bound.unsubscribe();
        account.unsubscribe();
      };
    },
    inboxPage(
      accountId: string,
      options: Omit<
        RealtimeRequestInputOf<'inbox.page'>,
        'workspaceId' | 'accountId'
      >,
      signal: AbortSignal
    ) {
      return remote().request(
        'inbox.page',
        { ...options, workspaceId, accountId },
        { signal, timeoutMs: 10000 }
      );
    },
    inboxEntry(accountId: string, id: string, signal: AbortSignal) {
      return remote().request(
        'inbox.get',
        { workspaceId, accountId, id },
        { signal, timeoutMs: 10000 }
      );
    },
    readNotification(accountId: string, id: string, signal: AbortSignal) {
      return remote().request(
        'inbox.mark-read',
        { workspaceId, accountId, id },
        { signal, timeoutMs: 10000 }
      );
    },
    unreadNotifications(accountId: string, signal: AbortSignal) {
      return remote().request(
        'inbox.unread',
        { workspaceId, accountId },
        { signal, timeoutMs: 10000 }
      );
    },
    watchNotifications(
      changed: () => void,
      invalidate: () => void,
      end: () => void
    ) {
      const service = remote();
      // Events for other workspaces can arrive here. Discard the global
      // payload, including counts, and re-check the current workspace.
      const observer = { next: changed, error: end, complete: end };
      const subscription = service
        .subscribe('notification.count.changed', {})
        .subscribe(observer);
      try {
        subscription.add(
          service
            .subscribe('workspace.access.changed', { workspaceId })
            .subscribe({ ...observer, next: invalidate })
        );
        return () => subscription.unsubscribe();
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
    },
    recordPolicy(
      input: RealtimeRequestInputOf<'workspace.records.access'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.access',
        { ...input, workspaceId },
        signal,
        input.task.action !== 'connect'
      );
    },
    applyRecordPolicy(
      input: RealtimeRequestInputOf<'workspace.records.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.apply',
        { ...input, request: { ...input.request, workspaceId } },
        { signal, timeoutMs: 10000 }
      );
    },
    recordFile(
      input: RealtimeRequestInputOf<'workspace.records.file'>,
      signal: AbortSignal,
      redact: () => void
    ) {
      return recordRead(
        'workspace.records.file',
        { ...input, workspaceId },
        signal,
        ['stage', 'finish'].includes(input.task.action) ? { redact } : true,
        fileTransferMs
      );
    },
    recordQuery(
      input: RealtimeRequestInputOf<'workspace.records.query'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.query',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordCommit(
      input: RealtimeRequestInputOf<'workspace.records.commit.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.commit.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordCommit(
      input: RealtimeRequestInputOf<'workspace.records.commit'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.commit',
        { ...input, workspaceId },
        signal
      );
    },
    recordHistory(
      input: RealtimeRequestInputOf<'workspace.records.history'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.history',
        { ...input, workspaceId },
        signal
      );
    },
    recordViews(
      input: RealtimeRequestInputOf<'workspace.records.views'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.views',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordViews(
      input: RealtimeRequestInputOf<'workspace.records.views.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.views.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordMigration(
      input: RealtimeRequestInputOf<'workspace.records.migration'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.migration',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordMigration(
      input: RealtimeRequestInputOf<'workspace.records.migration.apply'>,
      signal: AbortSignal,
      timeoutMs = migrationReviewMs
    ) {
      return remote().request(
        'workspace.records.migration.apply',
        { ...input, workspaceId },
        { signal, timeoutMs }
      );
    },
    recordHierarchy(
      input: RealtimeRequestInputOf<'workspace.records.hierarchy'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.hierarchy',
        { ...input, workspaceId },
        signal
      );
    },
    recordRemoval(
      input: RealtimeRequestInputOf<'workspace.records.remove'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.remove',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordRemoval(
      input: RealtimeRequestInputOf<'workspace.records.remove.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.remove.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordSync(
      input: RealtimeRequestInputOf<'workspace.records.checkpoint'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.checkpoint',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordSync(
      input: RealtimeRequestInputOf<'workspace.records.checkpoint.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.checkpoint.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordEdges(
      input: RealtimeRequestInputOf<'workspace.records.edges'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.edges',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordEdges(
      input: RealtimeRequestInputOf<'workspace.records.edges.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.edges.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordApproval(
      input: RealtimeRequestInputOf<'workspace.records.approval'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.approval',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordApproval(
      input: RealtimeRequestInputOf<'workspace.records.approval.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.approval.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordJobs(
      input: RealtimeRequestInputOf<'workspace.records.jobs'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.jobs',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordJobs(
      input: RealtimeRequestInputOf<'workspace.records.jobs.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.jobs.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordConnection(
      input: RealtimeRequestInputOf<'workspace.records.connection'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.connection',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordConnection(
      input: RealtimeRequestInputOf<'workspace.records.connection.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.connection.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordSubmissions(
      input: RealtimeRequestInputOf<'workspace.records.submissions'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.submissions',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordSubmissions(
      input: RealtimeRequestInputOf<'workspace.records.submissions.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.submissions.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    recordDelivery(
      input: RealtimeRequestInputOf<'workspace.records.delivery'>,
      signal: AbortSignal
    ) {
      return recordRead(
        'workspace.records.delivery',
        { ...input, workspaceId },
        signal
      );
    },
    applyRecordDelivery(
      input: RealtimeRequestInputOf<'workspace.records.delivery.apply'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.records.delivery.apply',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    records(
      input: RealtimeRequestInputOf<'workspace.records'>,
      signal: AbortSignal,
      save: RecordSave
    ) {
      return recordRead(
        'workspace.records',
        { ...input, workspaceId },
        signal,
        input.task.action === 'get' ? true : save
      );
    },
    documentPage(
      accountId: string,
      options: { after?: string; only?: string[]; limit: number },
      signal: AbortSignal
    ) {
      return remote().request(
        'workspace.documents.page',
        { ...options, workspaceId, accountId },
        { signal, timeoutMs: 10000 }
      );
    },
    async workspace(signal: AbortSignal) {
      return remote().request(
        'workspace.access.get',
        { workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    watchQuotas(ready: () => void, changed: () => void, closed: () => void) {
      const service = remote();
      const awaiting = new Set(['user', 'workspace']);
      const observer = (key: string) => ({
        next(event: unknown) {
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'ready' &&
            awaiting.delete(key)
          ) {
            if (!awaiting.size) ready();
          } else changed();
        },
        error: closed,
        complete: closed,
      });
      const options = { endOnDisconnect: true };
      const subscription = service
        .subscribe('user.quota-state.changed', {}, options)
        .subscribe(observer('user'));
      try {
        subscription.add(
          service
            .subscribe(
              'workspace.quota-state.changed',
              { workspaceId },
              options
            )
            .subscribe(observer('workspace'))
        );
        return () => subscription.unsubscribe();
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
    },
    async quotas(signal: AbortSignal) {
      const service = remote();
      const options = { signal, timeoutMs: 10000 };
      const [account, workspace] = await Promise.all([
        service.request('user.quota-state.get', {}, options),
        service.request('workspace.quota-state.get', { workspaceId }, options),
      ]);
      return { account, workspace };
    },
    async policy(signal: AbortSignal) {
      return remote().request(
        'workspace.config.get',
        { workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    openPolicySettings() {
      const dialogs = scope.get(WorkspaceDialogService);
      const existing = dialogs.dialogs$.value.find(
        item => item.type === 'setting'
      );
      // Desktop tracks subsequent tab changes inside the dialog. Its initial
      // props cannot tell us which tab the user has in front of them now.
      if (existing) return false;
      dialogs.open('setting', { activeTab: 'workspace:preference' });
      return true;
    },
    serverOrigin,
    async membership(
      request: MembershipRequest,
      accountId: string,
      signal: AbortSignal
    ): Promise<MembershipResponse> {
      const current = scope.get(WorkspaceServerService).server;
      if (!current || current.account$.value?.id !== accountId)
        throw new Error('Membership access denied');
      if (request.op === 'review') {
        await engine.doc.waitForSynced(workspaceId, signal, {
          delivered: true,
        });
        signal.throwIfAborted();
      }
      // Use the ordinary authenticated HTTP path for source controls. Never
      // follow a redirect with recipient details, queue or retry a mutation.
      const result = await current.fetch(
        '/api/workspaces/' + encodeURIComponent(workspaceId) + '/membership',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...request, accountId }),
          signal,
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          timeout: 0,
        }
      );
      return await result.json();
    },
    invitation(signal: AbortSignal) {
      return remote().request(
        'workspace.invitation.status',
        { workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewInvitation(
      action: InvitationAction,
      days: InvitationDays | null,
      signal: AbortSignal
    ) {
      await engine.doc.waitForSynced(workspaceId, signal, { delivered: true });
      signal.throwIfAborted();
      return remote().request(
        'workspace.invitation.review',
        { workspaceId, action, days },
        { signal, timeoutMs: 10000 }
      );
    },
    applyInvitation(review: InvitationReview, signal: AbortSignal) {
      return remote().request(
        'workspace.invitation.apply',
        { review },
        { signal, timeoutMs: 10000 }
      );
    },
    documentAccess(
      docId: string,
      after: string | undefined,
      limit: number,
      signal: AbortSignal
    ) {
      return remote().request(
        'doc.access.list',
        { workspaceId, docId, after, limit },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewGrant(
      docId: string,
      change: DirectGrantChange,
      signal: AbortSignal
    ) {
      await delivered(docId, signal);
      const snapshot = await remote().request(
        'doc.grant.review',
        { workspaceId, docId, change },
        { signal, timeoutMs: 10000 }
      );
      if (
        snapshot?.review?.revision &&
        (snapshot.review.revision.rootUpdatedAt === null) !==
          engine.usesWorkspaceState
      )
        return { review: null, sharedTitle: null };
      return snapshot;
    },
    applyGrant(review: DocumentGrantReview, signal: AbortSignal) {
      return remote().request(
        'doc.grant.apply',
        { review },
        { signal, timeoutMs: 10000 }
      );
    },
    watchDocumentAccess(
      docId: string,
      changed: () => void,
      end: () => void,
      disconnected?: () => void,
      workspaceChanged?: (() => void) | false,
      /** Once both document subscriptions have acknowledged readiness. */
      ready?: () => void
    ) {
      const service = remote();
      const awaiting = ready ? new Set(['grants', 'share']) : undefined;
      // The realtime client emits ready for each successful subscription.
      // Existing readers use that to refresh. Transfer checks subscribe and
      // revalidate explicitly, and must never treat ready as a revoked grant.
      const notice = (run: () => void, topic?: string) => (event: unknown) => {
        if (
          (workspaceChanged !== undefined || ready) &&
          event &&
          typeof event === 'object' &&
          'type' in event &&
          event.type === 'ready'
        ) {
          if (topic && awaiting?.delete(topic) && !awaiting.size) ready?.();
          return;
        }
        run();
      };
      const finish = (stop: () => void) => () => {
        awaiting?.clear();
        stop();
      };
      const observer = { error: finish(end), complete: finish(end) };
      const subscription = service
        .subscribe(
          'doc.grants.changed',
          { workspaceId, docId },
          { endOnDisconnect: !!disconnected }
        )
        .subscribe({
          ...observer,
          next: notice(changed, 'grants'),
          complete: finish(disconnected ?? end),
        });
      try {
        subscription.add(
          service
            .subscribe(
              'doc.share-state.changed',
              { workspaceId, docId },
              ready ? { endOnDisconnect: !!disconnected } : undefined
            )
            .subscribe({
              ...observer,
              next: notice(changed, 'share'),
              complete: finish(ready && disconnected ? disconnected : end),
            })
        );
        // Workspace notices include routine uploads. A caller watching many
        // documents can refresh once, separately from a targeted grant change.
        if (workspaceChanged !== false) {
          const broad = {
            ...observer,
            next: notice(workspaceChanged ?? changed),
          };
          subscription.add(
            service
              .subscribe('workspace.access.changed', { workspaceId })
              .subscribe(broad)
          );
          subscription.add(
            service
              .subscribe('workspace.members.changed', { workspaceId })
              .subscribe(broad)
          );
          subscription.add(
            service
              .subscribe('workspace.config.changed', { workspaceId })
              .subscribe(broad)
          );
        }
        return () => subscription.unsubscribe();
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
    },
    publicUrl(docId: string) {
      const baseUrl = serverOrigin();
      if (!baseUrl) return;
      return generateUrl({
        baseUrl,
        workspaceId: encodeURIComponent(workspaceId),
        pageId: encodeURIComponent(docId),
      });
    },
    listHistory(
      docId: string,
      before: number | undefined,
      limit: number,
      signal: AbortSignal
    ) {
      return remote().request(
        'doc.history.list',
        { workspaceId, docId, before, limit },
        { signal, timeoutMs: 10000 }
      );
    },
    async inspectHistory(
      docId: string,
      timestamp: number,
      mode: HistoryMode,
      signal: AbortSignal
    ) {
      if (mode === 'compare') await delivered(docId, signal);
      return remote().request(
        'doc.history.inspect',
        { workspaceId, docId, timestamp, mode },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewMention(
      docId: string,
      request: MentionRequest,
      signal: AbortSignal
    ) {
      await delivered(docId, signal);
      const response = await remote().request(
        'mention.review',
        { workspaceId, docId, request },
        { signal, timeoutMs: 10000 }
      );
      if (
        response &&
        'review' in response &&
        response.review?.revision &&
        (response.review.revision.rootUpdatedAt === null) !==
          engine.usesWorkspaceState
      )
        return { error: 'stale' } as const;
      return response;
    },
    applyMention(review: MentionReview, signal: AbortSignal) {
      return remote().request(
        'mention.apply',
        { review },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewHistory(docId: string, timestamp: number, signal: AbortSignal) {
      await delivered(docId, signal);
      const snapshot = await remote().request(
        'doc.history.review',
        { workspaceId, docId, timestamp },
        { signal, timeoutMs: 10000 }
      );
      if (
        snapshot &&
        'review' in snapshot &&
        snapshot.review?.revision &&
        (snapshot.review.revision.rootUpdatedAt === null) !==
          engine.usesWorkspaceState
      )
        return { error: 'stale' } as const;
      return snapshot;
    },
    applyHistory(review: HistoryReview, signal: AbortSignal) {
      return remote().request(
        'doc.history.apply',
        { review },
        { signal, timeoutMs: 10000 }
      );
    },
    historyConnected: async () => (await remote().status()).connected,
    openHistory(
      props: {
        docId: string;
        timestamp: number;
        title: string;
        author: string | null;
        snapshot: Uint8Array;
      },
      result: (status: 'closed' | 'unavailable') => void
    ) {
      const dialogs = scope.get(WorkspaceDialogService);
      if (dialogs.dialogs$.value.some(item => item.type === 'page-revision'))
        return;
      const dialog = dialogs.open(
        'page-revision',
        { workspaceId, ...props },
        status => result(status ?? 'closed')
      );
      return () => dialogs.close(dialog);
    },
    publicState(docId: string, signal: AbortSignal) {
      return remote().request(
        'doc.public-link.get',
        { workspaceId, docId },
        { signal, timeoutMs: 10000 }
      );
    },
    publicList(after: string | undefined, limit: number, signal: AbortSignal) {
      return remote().request(
        'doc.public-links.list',
        { workspaceId, after, limit },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewPublication(
      docId: string,
      action: PublicLinkAction,
      signal: AbortSignal
    ) {
      await delivered(docId, signal);
      const snapshot = await remote().request(
        'doc.public-link.review',
        { workspaceId, docId, action },
        { signal, timeoutMs: 10000 }
      );
      if (
        snapshot?.review?.revision &&
        (snapshot.review.revision.rootUpdatedAt === null) !==
          engine.usesWorkspaceState
      )
        return { review: null, sharedTitle: null };
      return snapshot;
    },
    applyPublication(review: PublicLinkReview, signal: AbortSignal) {
      return remote().request(
        'doc.public-link.apply',
        { review },
        { signal, timeoutMs: 10000 }
      );
    },
    async reviewDeletion(docId: string, signal: AbortSignal) {
      await delivered(docId, signal);
      const snapshot = await remote().request(
        'doc.trash.review',
        { workspaceId, docId },
        { signal, timeoutMs: 10000 }
      );
      if (
        snapshot?.review &&
        (snapshot.review.rootUpdatedAt === null) !== engine.usesWorkspaceState
      )
        return { review: null, sharedTitle: null };
      return snapshot;
    },
    commentEntries(
      query: Omit<CommentEntryQuery, 'workspaceId'>,
      signal: AbortSignal
    ) {
      return remote().request(
        'comment.entries.get',
        { ...query, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    replaceComment(
      input: Omit<
        RealtimeRequestInputOf<'comment.snapshot.replace'>,
        'workspaceId'
      >,
      signal: AbortSignal
    ) {
      return remote().request(
        'comment.snapshot.replace',
        { ...input, workspaceId },
        { signal, timeoutMs: 10000 }
      );
    },
    people(query: WorkspacePeopleQuery, signal: AbortSignal) {
      return scope.get(MemberSearchStore).active(workspaceId, query, signal);
    },
    pickMember(
      props: Parameters<WORKSPACE_DIALOG_SCHEMA['member-picker']>[0],
      result: (
        value: ReturnType<WORKSPACE_DIALOG_SCHEMA['member-picker']>
      ) => void
    ) {
      const dialogs = scope.get(WorkspaceDialogService);
      if (dialogs.dialogs$.value.some(item => item.type === 'member-picker'))
        return;
      const dialog = dialogs.open('member-picker', props, member =>
        result(member ?? null)
      );
      return () => dialogs.close(dialog);
    },
    members(skip: number, take: number, signal: AbortSignal) {
      return remote().request(
        'workspace.member-roles.get',
        { workspaceId, skip, take },
        { signal, timeoutMs: 10000 }
      );
    },
    watchAccess,
  };
}
