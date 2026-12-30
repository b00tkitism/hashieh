import {
  type CalendarAccountsQuery,
  calendarAccountsQuery,
  type CalendarEventsQuery,
  calendarEventsQuery,
  type UpdateWorkspaceCalendarsMutation,
  updateWorkspaceCalendarsMutation,
  workspaceCalendarAvailabilityQuery,
  type WorkspaceCalendarItemInput,
  type WorkspaceCalendarsQuery,
  workspaceCalendarsQuery,
  workspaceCalendarSubscriptionsQuery,
} from '@affine/graphql';
import { Store } from '@toeverything/infra';
import { BehaviorSubject } from 'rxjs';

import type { WorkspaceServerService } from '../../cloud';
import type { WorkspaceService } from '../../workspace';

export class CalendarStore extends Store {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceServerService: WorkspaceServerService
  ) {
    super();
  }

  private get gql() {
    return this.workspaceServerService.server?.gql;
  }

  private get workspaceId() {
    return this.workspaceService.workspace.id;
  }

  /** Native refreshes invalidate any concurrent external projection. No
   * account or event data is retained in this signal. */
  readonly revision$ = new BehaviorSubject(0);

  /** Read just the active actor, workspace selection and subscription labels.
   * Keep these scoped reads independent of the settings and event caches. */
  async fetchSelectedCalendars(signal: AbortSignal) {
    const gql = this.gql;
    if (!gql) throw new Error('Calendar unavailable');
    return gql({
      query: workspaceCalendarSubscriptionsQuery,
      variables: { workspaceId: this.workspaceId },
      context: { signal },
    });
  }

  async fetchCalendarAvailability(
    from: string,
    to: string,
    signal: AbortSignal
  ) {
    const gql = this.gql;
    if (!gql) throw new Error('Calendar unavailable');
    return gql({
      query: workspaceCalendarAvailabilityQuery,
      variables: { workspaceId: this.workspaceId, from, to },
      context: { signal },
    });
  }

  async fetchAccounts(signal?: AbortSignal) {
    const gql = this.gql;
    if (!gql)
      return [] satisfies NonNullable<
        CalendarAccountsQuery['currentUser']
      >['calendarAccounts'];
    const data = await gql({
      query: calendarAccountsQuery,
      context: { signal },
    });
    this.revision$.next(this.revision$.value + 1);
    return data.currentUser?.calendarAccounts ?? [];
  }

  async fetchWorkspaceCalendars(signal?: AbortSignal) {
    const gql = this.gql;
    if (!gql)
      return [] satisfies WorkspaceCalendarsQuery['workspace']['calendars'];
    const data = await gql({
      query: workspaceCalendarsQuery,
      variables: { workspaceId: this.workspaceId },
      context: { signal },
    });
    this.revision$.next(this.revision$.value + 1);
    return data.workspace.calendars;
  }

  async updateWorkspaceCalendars(items: WorkspaceCalendarItemInput[]) {
    const gql = this.gql;
    if (!gql) {
      throw new Error('No graphql service available');
    }
    const data = await gql({
      query: updateWorkspaceCalendarsMutation,
      variables: {
        input: {
          workspaceId: this.workspaceId,
          items,
        },
      },
    });
    this.revision$.next(this.revision$.value + 1);
    return data.updateWorkspaceCalendars satisfies UpdateWorkspaceCalendarsMutation['updateWorkspaceCalendars'];
  }

  async fetchEvents(
    workspaceCalendarId: string,
    from: string,
    to: string,
    signal?: AbortSignal
  ) {
    const gql = this.gql;
    if (!gql)
      return [] satisfies CalendarEventsQuery['workspace']['calendars'][number]['events'];
    const data = await gql({
      query: calendarEventsQuery,
      variables: {
        workspaceId: this.workspaceId,
        from,
        to,
      },
      context: { signal },
    });
    this.revision$.next(this.revision$.value + 1);
    const calendars = data.workspace.calendars;
    const calendar = calendars.find(item => item.id === workspaceCalendarId);
    return calendar?.events ?? [];
  }
}
