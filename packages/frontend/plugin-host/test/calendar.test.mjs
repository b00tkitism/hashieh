import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith, Subject } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'calendar.read';
const settings = 'settings.open';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const listQuery = 'workspaceCalendarSubscriptions';
const eventsQuery = 'workspaceCalendarAvailability';
const uuid = i => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const first = uuid(1),
  second = uuid(2),
  missing = uuid(3),
  foreign = uuid(4);
const from = Date.parse('2026-03-08T05:00:00Z');
const to = Date.parse('2026-03-09T04:00:00Z');
const range = { from, to };
const iso = ms => new Date(ms).toISOString();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail('No calendar delivery');
}
const item = (id, change = {}) => ({
  id,
  accountId: 'mine',
  displayName: 'جلسه',
  enabled: true,
  timezone: 'America/New_York',
  externalCalendarId: 'secret@example.test',
  ...change,
});
const busy = (id, change = {}) => ({
  id: uuid(id),
  subscriptionId: first,
  startAtUtc: iso(from + 1000),
  endAtUtc: iso(to - 1000),
  allDay: false,
  status: 'confirmed',
  originalTimezone: null,
  title: 'secret title',
  description: 'secret body',
  location: 'secret link',
  externalEventId: 'secret-id',
  visibility: 'private',
  ...change,
});
async function setup(t, cloud = true) {
  const s = await setupWorkbench(t, cloud, [read, settings]);
  const { server, scope, ws, ctx, binding } = s;
  server.access.permissions.Workspace_Settings_Read = true;
  const accounts = [
    {
      id: 'mine',
      status: 'active',
      email: 'secret@example.test',
      calendars: [
        item(first),
        item(second, { displayName: null, timezone: 'Mars/Secret' }),
        item(missing, { displayName: 'secret disabled', enabled: false }),
        item(uuid(5), { displayName: 'secret unattached' }),
        item(uuid(6), { displayName: 'secret hidden' }),
      ],
    },
    {
      id: 'dropped',
      status: 'disabled',
      calendars: [
        item(uuid(7), { accountId: 'dropped', displayName: 'secret closed' }),
      ],
    },
  ];
  const group = {
    id: 'group',
    workspaceId: ws.id,
    enabled: true,
    items: [first, second, missing, foreign, uuid(6), uuid(7)].map(
      subscriptionId => ({
        subscriptionId,
        enabled: subscriptionId !== uuid(6),
      })
    ),
    events: [
      busy(101),
      busy(102, { subscriptionId: second, originalTimezone: 'Asia/Tehran' }),
      busy(103, { subscriptionId: missing }),
      busy(104, { subscriptionId: foreign }),
      busy(105, { subscriptionId: uuid(6) }),
    ],
  };
  const groups = [group];
  const queries = [];
  const controls = {};
  server.gql = async ({ query, variables, context }) => {
    if (query.op === 'calendarAccounts')
      return { currentUser: { calendarAccounts: accounts } };
    if (query.op === 'calendarEvents' || query.op === 'workspaceCalendars')
      return { workspace: { calendars: groups } };
    queries.push({
      operation: query.op,
      source: query.query,
      variables,
      signal: context.signal,
    });
    if (query.op !== listQuery && query.op !== eventsQuery)
      throw new Error('Unexpected query');
    const result = structuredClone({
      currentUser: {
        id: 'alice',
        ...(query.op === listQuery && { calendarAccounts: accounts }),
      },
      workspace: { id: ws.id, calendars: groups },
    });
    await controls.before?.(query.op, result, context.signal);
    return result;
  };
  const opened = [];
  binding.openSettingsPage = (key, check) => {
    check();
    opened.push(key);
  };
  const source = () => scope.get(app.CalendarStore);
  const api = ctx.calendar;
  const list = options => api.list(ws, options);
  const events = (selection = range, options) =>
    api.events(ws, selection, options);
  const open = options => api.openSettings(ws, options);
  return {
    ...s,
    accounts,
    group,
    groups,
    queries,
    controls,
    opened,
    source,
    api,
    list,
    events,
    open,
  };
}

test('authorized active subscriptions are the intersection of this account and workspace selection', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('calendar'));
  const listed = await s.list();
  assert.deepEqual(listed.items, [
    { id: first, name: 'جلسه', timeZone: 'America/New_York' },
    { id: second, name: null, timeZone: null },
  ]);
  assert.equal(listed.cursor, undefined);
  assert(!JSON.stringify(listed).includes('secret'));
  assert(
    s.queries.every(
      q => q.operation === listQuery && q.variables.workspaceId === s.ws.id
    )
  );
  s.group.enabled = false;
  assert.deepEqual((await s.list()).items, []);
  assert.deepEqual((await s.events()).items, []);
  assert(!s.queries.some(q => q.operation === eventsQuery));
  s.group.enabled = true;
  s.accounts[0].status = 'inactive';
  assert.deepEqual((await s.list()).items, []);
});

test('native event range uses UTC instants and excludes other calendars, private fields and cancelled occurrences', async t => {
  const s = await setup(t);
  s.group.events.push(
    busy(106, { status: 'CANCELLED' }),
    busy(107, { subscriptionId: uuid(5) }),
    busy(108, { subscriptionId: uuid(7) })
  );
  const result = await s.events();
  assert.deepEqual(result.items, [
    {
      id: uuid(101),
      calendarId: first,
      startAt: from + 1000,
      endAt: to - 1000,
      allDay: false,
      timeZone: 'America/New_York',
      visibility: 'busy',
    },
    {
      id: uuid(102),
      calendarId: second,
      startAt: from + 1000,
      endAt: to - 1000,
      allDay: false,
      timeZone: 'Asia/Tehran',
      visibility: 'busy',
    },
  ]);
  assert(!JSON.stringify(result).includes('secret'));
  assert.deepEqual(
    s.queries.map(q => q.operation),
    [listQuery, eventsQuery, listQuery]
  );
  for (const q of s.queries)
    assert.doesNotMatch(
      q.source,
      /\b(?:providerAccountId|email|lastError|externalCalendarId|externalEventId|title|location|description|raw|recurrenceId)\b/
    );
  assert.deepEqual(s.queries[1].variables, {
    workspaceId: s.ws.id,
    from: iso(from),
    to: iso(to),
  });
  const one = await s.events({ ...range, calendarIds: [second] });
  assert.deepEqual(one.items, [result.items[1]]);
  await assert.rejects(s.events({ ...range, calendarIds: [missing] }), denied);
  await assert.rejects(s.events({ ...range, calendarIds: [foreign] }), denied);
});

test('all-day DST and overlapping events are preserved at exclusive midnight boundaries, including deduplication', async t => {
  const s = await setup(t);
  s.group.events = [
    busy(10, { allDay: true, startAtUtc: iso(from), endAtUtc: iso(to) }),
    busy(11, { startAtUtc: iso(from - 1000), endAtUtc: iso(from) }),
    busy(12, { startAtUtc: iso(to), endAtUtc: iso(to + 1000) }),
    busy(13, {
      startAtUtc: iso(from - 1000),
      endAtUtc: iso(to + 1000),
      originalTimezone: 'Bad/Zone',
    }),
    busy(14, {
      startAtUtc: '2026-03-08T03:30:00-04:00',
      endAtUtc: '2026-03-08T03:45:00-04:00',
    }),
  ];
  s.groups.push({ ...s.group, id: 'other' });
  const data = await s.events();
  assert.deepEqual(
    data.items.map(event => event.id),
    [uuid(13), uuid(10), uuid(14)]
  );
  const [whole, day, timed] = data.items;
  assert.equal(day.allDay, true);
  assert.equal(day.timeZone, 'America/New_York');
  assert.equal(day.endAt - day.startAt, 23 * 3600000);
  assert.equal(whole.timeZone, null);
  assert.equal(whole.startAt, from - 1000);
  assert.equal(whole.endAt, to + 1000);
  assert.equal(timed.startAt, Date.parse('2026-03-08T07:30:00Z'));
  s.group.events.push(busy(10));
  await assert.rejects(s.events(), stale);
});

test('row and event pages pin the current range and visible version, account, grant and method', async t => {
  const s = await setup(t);
  const list = await s.list({ limit: 1 });
  assert.deepEqual(
    list.items.map(row => row.id),
    [first]
  );
  assert(list.cursor);
  assert.deepEqual(
    (await s.list({ cursor: list.cursor })).items.map(row => row.id),
    [second]
  );
  await assert.rejects(s.events(range, { cursor: list.cursor }), stale);
  const { cursor } = await s.events(range, { limit: 1 });
  assert(cursor);
  assert.equal((await s.events(range, { cursor })).items[0].id, uuid(102));
  await assert.rejects(s.events({ ...range, to: to + 1 }, { cursor }), stale);
  s.group.events[1].endAtUtc = iso(to - 2000);
  await assert.rejects(s.events(range, { cursor }), stale);
  s.accounts[0].calendars[0].displayName = 'new';
  await assert.rejects(s.list({ cursor: list.cursor }), stale);
  const next = await s.list({ limit: 1 });
  s.grant(read, false);
  await assert.rejects(s.list({ cursor: next.cursor }), denied);
  s.grant(read, true);
  await assert.rejects(s.list({ cursor: next.cursor }), stale);
});

test('strict range and paging bounds reject unsafe inputs before any calendar query', async t => {
  const s = await setup(t);
  for (const invalidRange of [
    { from, to: from },
    { from, to: from + 33 * 86400000 },
    { from: NaN, to },
    { from: iso(from), to },
    { ...range, calendarIds: [] },
    { ...range, calendarIds: [first, first] },
    { ...range, calendarIds: ['unsafe@example.test'] },
    { ...range, title: true },
  ])
    await assert.rejects(s.events(invalidRange), invalid);
  await assert.rejects(s.list({ limit: 101 }), invalid);
  await assert.rejects(s.list({ cursor: 'x' }), invalid);
  await assert.rejects(s.open({ subscription: first }), invalid);
  assert.throws(() => s.api.onDidChange(s.ws, range, null), invalid);
  assert.deepEqual(s.queries, []);
  s.group.events = Array.from({ length: 8193 }, () => busy(1));
  await assert.rejects(s.events(), { code: 'limit' });
});

test('a permitted member can read and open host settings, and grants are independent', async t => {
  const s = await setup(t);
  for (const role of ['Admin', 'Collaborator', 'External']) {
    s.server.access.role = role;
    assert.equal((await s.list()).items.length, 2);
  }
  s.grant(read, false);
  await assert.rejects(s.events(), denied);
  assert.deepEqual(await s.open(), { status: 'opened' });
  assert.deepEqual(s.opened, ['integration:calendar']);
  s.grant(read, true);
  s.grant(settings, false);
  await assert.rejects(s.open(), denied);
  assert.equal((await s.events()).items.length, 2);
  s.grant(settings, true);
  s.server.access.permissions.Workspace_Settings_Read = false;
  await assert.rejects(s.open(), denied);
  await assert.rejects(s.list(), denied);
  assert.deepEqual(s.opened, ['integration:calendar']);
  const local = await setup(t, false);
  await assert.rejects(local.list(), unavailable);
  await assert.rejects(local.events(), unavailable);
  await assert.rejects(local.open(), unavailable);
  assert.throws(
    () => local.api.onDidChange(local.ws, range, () => {}),
    unavailable
  );
  assert.deepEqual(local.queries, []);
});
test('wrong actor, workspace, group and subscription account are denied before exposing labels or times', async t => {
  const s = await setup(t);
  for (const name of [listQuery, eventsQuery]) {
    for (const mutate of [
      data => {
        data.currentUser.id = 'other';
      },
      data => {
        data.workspace.id = 'other';
      },
      data => {
        data.workspace.calendars[0].workspaceId = 'other';
      },
    ]) {
      s.controls.before = (query, data) => {
        if (query === name) mutate(data);
      };
      await assert.rejects(s.events(), denied);
    }
  }
  s.controls.before = undefined;
  s.accounts[0].calendars[0].accountId = 'other';
  await assert.rejects(s.list(), denied);
  s.accounts[0].calendars[0].accountId = 'mine';
  s.group.events[0].startAtUtc = '2026-03-08T11:00:00';
  await assert.rejects(s.events(), unavailable);
  s.controls.before = () => {
    throw new Error('secret service details');
  };
  await assert.rejects(s.list(), error => !String(error).includes('secret'));
});

test('workspace selection, provider and access changes during a read withhold all data', async t => {
  const s = await setup(t);
  s.controls.before = (op, data) => {
    if (op === eventsQuery)
      data.workspace.calendars[0].items[0].enabled = false;
  };
  await assert.rejects(s.events(), stale);
  s.controls.before = op => {
    if (op === eventsQuery) s.accounts[0].status = 'inactive';
  };
  await assert.rejects(s.events(), stale);
  s.accounts[0].status = 'active';
  s.controls.before = op => {
    if (op === eventsQuery)
      s.server.access.permissions.Workspace_Settings_Read = false;
  };
  await assert.rejects(s.events(), denied);
  s.server.access.permissions.Workspace_Settings_Read = true;
  s.controls.before = op => {
    if (op === eventsQuery) return s.source().fetchWorkspaceCalendars();
  };
  await assert.rejects(s.events(), stale);
  s.controls.before = op => {
    if (op === eventsQuery)
      s.topic('workspace.members.changed').next({ changed: true });
  };
  await assert.rejects(s.events(), stale);
  s.controls.before = op => {
    if (op === eventsQuery)
      s.topic('workspace.access.changed').next({
        changed: true,
        reason: 'quota-state-changed',
      });
  };
  assert.equal((await s.events()).items.length, 2);
});

test('abort, grant withdrawal, loss of membership and account switch cancel outstanding native reads', async t => {
  for (const reason of ['abort', 'membership', 'grant', 'account']) {
    const s = await setup(t);
    const started = Promise.withResolvers(),
      hold = Promise.withResolvers();
    const control = new AbortController();
    s.controls.before = async (op, _, signal) => {
      if (op === eventsQuery) {
        started.resolve(signal);
        await hold.promise;
      }
    };
    const pending = s.events(range, { signal: control.signal });
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    if (reason === 'abort') control.abort();
    if (reason === 'membership')
      s.topic('workspace.members.changed').next({ changed: true });
    if (reason === 'grant') s.grant(read, false);
    if (reason === 'account') s.server.account$.next({ id: 'other' });
    assert(signal.aborted);
    hold.resolve();
    await assert.rejects(pending);
    assert.equal(s.topic('workspace.members.changed').observed, false);
  }
});

test('native change notices are debounced and scoped to visible event times and selected names', async t => {
  const s = await setup(t);
  const notices = [];
  const sub = s.api.onDidChange(s.ws, range, event => notices.push(event));
  t.after(() => sub.dispose());
  await until(() => notices.length);
  assert.deepEqual(notices, [
    { status: 'ready', calendars: true, events: true },
  ]);
  const source = s.source();
  s.group.events[0].title = 'another secret';
  s.group.events[3].endAtUtc = iso(to - 4000);
  const count = s.queries.length;
  await source.fetchEvents(s.group.id, iso(from), iso(to));
  await until(() => s.queries.length >= count + 3);
  assert.equal(notices.length, 1);
  s.group.events[0].endAtUtc = iso(to - 3000);
  await source.fetchEvents(s.group.id, iso(from), iso(to));
  await source.fetchEvents(s.group.id, iso(from), iso(to));
  await until(() => notices.length === 2);
  assert.deepEqual(notices[1], {
    status: 'ready',
    calendars: false,
    events: true,
  });
  s.accounts[0].calendars[0].displayName = 'روز کاری';
  await source.fetchAccounts();
  await until(() => notices.length === 3);
  assert.deepEqual(notices[2], {
    status: 'ready',
    calendars: true,
    events: false,
  });
  s.server.access.permissions.Workspace_Settings_Read = false;
  s.topic('workspace.members.changed').next({ changed: true });
  assert.deepEqual(notices.at(-1), {
    status: 'unavailable',
    calendars: false,
    events: false,
  });
  await until(() => notices.at(-1).status === 'permission_denied');
  assert(!JSON.stringify(notices).includes('secret'));
  sub.dispose();
  assert.equal(s.topic('workspace.members.changed').observed, false);
});

test('offline reporting, revocation and disposal clear subscriptions and suppress late updates', async t => {
  const s = await setup(t);
  const notices = [];
  const watcher = s.api.onDidChange(s.ws, range, change =>
    notices.push(change)
  );
  t.after(() => watcher.dispose());
  await until(() => notices.length === 1);
  s.topic('workspace.members.changed').complete();
  assert.deepEqual(notices.at(-1), {
    status: 'offline',
    calendars: false,
    events: false,
  });
  s.grant(read, false);
  assert.equal(s.topic('workspace.access.changed').observed, false);
  const next = await setup(t);
  const ready = Promise.withResolvers();
  const hold = Promise.withResolvers();
  const late = [];
  next.controls.before = async (_, __, signal) => {
    ready.resolve(signal);
    await hold.promise;
  };
  const sub = next.api.onDidChange(next.ws, range, value => late.push(value));
  const pending = await ready.promise;
  sub.dispose();
  assert(pending.aborted);
  hold.resolve();
  await wait(1);
  assert.deepEqual(late, []);
  assert.equal(next.topic('workspace.access.changed').observed, false);
});
test('loss of a persistent access subscription during a held read keeps its backoff and correct status', async t => {
  for (const status of ['permission_denied', 'offline']) {
    const s = await setup(t);
    const started = Promise.withResolvers(),
      hold = Promise.withResolvers();
    s.controls.before = async (op, _, signal) => {
      if (op === eventsQuery) {
        started.resolve(signal);
        await hold.promise;
      }
    };
    const subscribe = s.server.realtime.subscribe;
    const persistent = new Subject();
    let attempts = 0;
    s.server.realtime.subscribe = name => {
      if (name === 'workspace.members.changed' && ++attempts === 1)
        return persistent.pipe(startWith({ type: 'ready' }));
      return subscribe(name);
    };
    const changes = [];
    const sub = s.api.onDidChange(s.ws, range, event => changes.push(event));
    t.after(() => sub.dispose());
    const signal = await started.promise;
    if (status === 'offline') persistent.complete();
    else persistent.error(new Error('Denied'));
    assert(signal.aborted);
    hold.resolve();
    await wait(800);
    assert.deepEqual(changes, [{ status, calendars: false, events: false }]);
    assert.equal(attempts, 2);
    sub.dispose();
  }
});
