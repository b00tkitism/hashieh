import { CalendarStore } from '../../core/src/modules/integration/store/calendar';
import { type AccessSession, denied, unavailable } from './access-session';
import { affineWorkspace } from './affine-workspace';
import { PluginError } from './errors';
import { digest } from './resource';

type Subscriptions = Awaited<
  ReturnType<CalendarStore['fetchSelectedCalendars']>
>;
type Availability = Awaited<
  ReturnType<CalendarStore['fetchCalendarAvailability']>
>;
export type CalendarRange = {
  from: number;
  to: number;
  calendarIds?: readonly string[];
};
export type CalendarInfo = {
  id: string;
  name: string | null;
  timeZone: string | null;
};
export type CalendarEvent = {
  id: string;
  calendarId: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timeZone: string | null;
  visibility: 'busy';
};

export const calendarId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;
export const calendarStale = () =>
  new PluginError('stale', 'Read the calendar again');
const tooLarge = () =>
  new PluginError('limit', 'Choose a shorter calendar range');
const fingerprint = (value: unknown) =>
  digest(new TextEncoder().encode(JSON.stringify(value)));
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function identifier(value: string) {
  if (typeof value !== 'string' || !calendarId.test(value)) throw unavailable();
  return value;
}
function label(value: string | null) {
  if (!value) return null;
  if (typeof value !== 'string' || value.length > 512) throw unavailable();
  return (
    value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim() || null
  );
}
function zoneReader() {
  const validated = new Map<string, string | null>();
  return (value: string | null) => {
    if (
      !value ||
      typeof value !== 'string' ||
      value.length > 96 ||
      !/^[a-z][a-z0-9_/+-]*$/iu.test(value)
    )
      return null;
    if (validated.has(value)) return validated.get(value) ?? null;
    if (validated.size >= 128) throw tooLarge();
    let result: string | null = null;
    try {
      result = new Intl.DateTimeFormat('en', {
        timeZone: value,
      }).resolvedOptions().timeZone;
    } catch {
      /* A missing or unrecognized zone must never inherit the device zone. */
    }
    validated.set(value, result);
    return result;
  };
}

function checkScope(
  session: AccessSession,
  data: Subscriptions | Availability
) {
  session.validate();
  if (
    !session.account?.id ||
    data?.currentUser?.id !== session.account.id ||
    data.workspace?.id !== session.workspace.id
  )
    throw denied();
  const groups = data.workspace.calendars;
  if (!Array.isArray(groups) || groups.length > 128) throw unavailable();
  const ids = new Set<string>();
  let total = 0;
  for (const group of groups) {
    if (
      group.workspaceId !== session.workspace.id ||
      !group.id ||
      ids.has(group.id)
    )
      throw denied();
    if (!Array.isArray(group.items) || (total += group.items.length) > 4096)
      throw unavailable();
    ids.add(group.id);
  }
}

function selected(
  session: AccessSession,
  data: Subscriptions,
  zone: ReturnType<typeof zoneReader>
) {
  checkScope(session, data);
  const accounts = data.currentUser?.calendarAccounts;
  if (!Array.isArray(accounts) || accounts.length > 128) throw unavailable();
  const own = new Map<string, CalendarInfo>();
  let count = 0;
  for (const account of accounts) {
    if (!account.id || account.status !== 'active') continue;
    if (
      !Array.isArray(account.calendars) ||
      (count += account.calendars.length) > 4096
    )
      throw unavailable();
    for (const entry of account.calendars) {
      if (entry.enabled !== true) continue;
      if (entry.accountId !== account.id || own.has(entry.id)) throw denied();
      own.set(entry.id, {
        id: identifier(entry.id),
        name: label(entry.displayName),
        timeZone: zone(entry.timezone),
      });
    }
  }
  const visible = new Map<string, CalendarInfo>();
  const groups = new Map<string, Set<string>>();
  for (const group of data.workspace.calendars) {
    if (group.enabled !== true) continue;
    const ids = new Set<string>();
    for (const item of group.items) {
      const row = own.get(item.subscriptionId);
      if (!row || item.enabled !== true) continue;
      visible.set(row.id, row);
      ids.add(row.id);
    }
    if (ids.size) groups.set(group.id, ids);
  }
  const calendars = [...visible.values()].sort((a, b) => order(a.id, b.id));
  const membership = Array.from(
    groups,
    ([group, ids]) => [group, [...ids].sort()] as const
  ).sort(([a], [b]) => order(a, b));
  return {
    calendars,
    visible,
    groups,
    revision: JSON.stringify([calendars, membership]),
  };
}

function instant(value: string) {
  if (
    typeof value !== 'string' ||
    value.length > 40 ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(
      value
    )
  )
    throw unavailable();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw unavailable();
  return ms;
}

/** There is no authoritative provider privacy classification in native
 * calendar records. Never request event text. Project only availability. */
function eventsFor(
  session: AccessSession,
  data: Availability,
  range: CalendarRange,
  allowed: ReturnType<typeof selected>,
  zone: ReturnType<typeof zoneReader>
) {
  checkScope(session, data);
  const requested = range.calendarIds && new Set(range.calendarIds);
  const events = new Map<string, CalendarEvent>();
  const groups = new Set<string>();
  let seen = 0;
  for (const group of data.workspace.calendars) {
    const ids = allowed.groups.get(group.id);
    if (!ids) continue;
    if (group.enabled !== true) throw calendarStale();
    const included = new Set(
      group.items
        .filter(item => item.enabled === true)
        .map(item => item.subscriptionId)
    );
    for (const id of ids) if (!included.has(id)) throw calendarStale();
    groups.add(group.id);
    if (!Array.isArray(group.events) || (seen += group.events.length) > 8192)
      throw tooLarge();
    for (const value of group.events) {
      const calendarId = value.subscriptionId;
      if (!ids.has(calendarId) || (requested && !requested.has(calendarId)))
        continue;
      if (
        value.status &&
        ['cancelled', 'canceled', 'deleted'].includes(
          value.status.toLowerCase()
        )
      )
        continue;
      const startAt = instant(value.startAtUtc);
      const endAt = instant(value.endAtUtc);
      if (startAt >= range.to || endAt <= range.from || startAt >= endAt)
        continue;
      if (typeof value.allDay !== 'boolean') throw unavailable();
      const entry: CalendarEvent = {
        id: identifier(value.id),
        calendarId,
        startAt,
        endAt,
        allDay: value.allDay,
        timeZone: value.originalTimezone
          ? zone(value.originalTimezone)
          : (allowed.visible.get(calendarId)?.timeZone ?? null),
        visibility: 'busy',
      };
      const prior = events.get(entry.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(entry))
        throw calendarStale();
      events.set(entry.id, entry);
    }
  }
  if (groups.size !== allowed.groups.size) throw calendarStale();
  return [...events.values()].sort(
    (a, b) => a.startAt - b.startAt || a.endAt - b.endAt || order(a.id, b.id)
  );
}

export function nativeCalendar(session: AccessSession) {
  const { scope } = affineWorkspace(session.workspace);
  const store = scope.get(CalendarStore);
  const source = store.revision$;
  const before = source.value;
  function validate() {
    session.validate();
    if (source.value !== before) throw calendarStale();
  }
  return {
    validate,
    source,
    async read(range?: CalendarRange) {
      const zone = zoneReader();
      const subscriptions = async () =>
        selected(
          session,
          await session.request(signal => store.fetchSelectedCalendars(signal)),
          zone
        );
      const initial = await subscriptions();
      validate();
      if (range?.calendarIds?.some(id => !initial.visible.has(id)))
        throw denied();
      let events: CalendarEvent[] = [];
      if (range && initial.calendars.length) {
        const data = await session.request(signal =>
          store.fetchCalendarAvailability(
            new Date(range.from).toISOString(),
            new Date(range.to).toISOString(),
            signal
          )
        );
        validate();
        events = eventsFor(session, data, range, initial, zone);
      }
      const [calendarsVersion, eventsVersion] = await Promise.all([
        fingerprint(initial.calendars),
        fingerprint(events),
      ]);
      validate();
      const latest = await subscriptions();
      validate();
      if (initial.revision !== latest.revision) throw calendarStale();
      return {
        calendars: latest.calendars,
        events,
        calendarsVersion,
        eventsVersion,
      };
    },
  };
}
