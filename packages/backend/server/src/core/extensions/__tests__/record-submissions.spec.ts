import { randomUUID } from 'node:crypto';

import {
  fitsSubmission,
  generatedSubmissionFields,
  submissionBody,
  type SubmissionConfig,
  submissionDraft,
  submissionLife,
} from '@affine/realtime/record-submissions';
import type {
  Enrollment,
  RecordIdentity,
  RecordType,
  RecordValues,
} from '@affine/realtime/records';
import test from 'ava';

import { buildAppModule } from '../../../app.module';
import { Env, Flavor } from '../../../env';
import { scopeFor } from '../authority';
import { RecordRights } from '../permissions';
import { type SubmissionIntake } from '../record-submission-intake';
import { schemaBinding } from '../record-submission-renewal';
import {
  endpointSummary,
  invitationDigest,
  mayEnableSubmission,
  type StoredSubmission,
} from '../record-submission-store';
import {
  ExtensionSubmissionController,
  ExtensionSubmissionModule,
} from '../submission-api';

const schema: RecordType = {
  type: 'entry',
  version: 1,
  fields: [
    { key: 'code', kind: 'text', required: true, unique: true },
    { key: 'title', kind: 'text', required: true },
    { key: 'amount', kind: 'number' },
    { key: 'asset', kind: 'attachment' },
    { key: 'parent', kind: 'reference', targetType: 'entry' },
    { key: 'private', kind: 'boolean', read: 'admin', write: 'admin' },
    { key: 'phase', kind: 'choice', options: ['new', 'done'] },
  ],
  checks: {
    version: 1,
    rules: [
      {
        kind: 'transition',
        field: 'phase',
        initial: ['new'],
        edges: [{ from: 'new', to: 'done' }],
      },
    ],
  },
};
const identity: RecordIdentity = {
  protocol: 1,
  accountId: 'alice',
  workspaceId: 'room',
  extensionId: 'org.example.submissions',
  packageDigest: 'sha256:' + '1'.repeat(64),
  packageVersion: '1.0.0',
};
function fixture() {
  const meta: Enrollment = {
    definitions: [schema],
    approvedAt: 1,
    approvedBy: 'alice',
    enrollmentId: randomUUID(),
    policyVersion: randomUUID(),
    packageDigest: identity.packageDigest,
    packageVersion: identity.packageVersion,
    policy: {
      enabled: true,
      roles: [
        {
          key: 'managers',
          actions: ['administer', 'automate', 'view', 'create'],
        },
      ],
      bindings: [{ native: 'admin', role: 'managers' }],
      restrictions: [],
    },
  };
  const rights = () =>
    new RecordRights(
      identity,
      { role: 'admin', guest: false, generation: 1n },
      meta,
      schema
    );
  const config: SubmissionConfig = {
    fields: ['title', 'amount'],
    fixed: { phase: 'new', private: false },
    limit: 3,
    audience: 'signed-in',
    expiresAt: Date.now() + 3600000,
  };
  return { rights, meta, config };
}

test('X22 renewal tolerates unrelated optional additions but refuses changes to approved field meanings and generated keys', t => {
  const { config } = fixture();
  const binding = (fields: RecordType['fields']) =>
    schemaBinding({ ...schema, version: 2, fields }, config);
  const original = schemaBinding(schema, config);
  t.is(original, binding([...schema.fields, { key: 'memo', kind: 'text' }]));
  t.not(
    original,
    binding([...schema.fields, { key: 'memo', kind: 'text', required: true }])
  );
  t.not(
    original,
    binding(
      schema.fields.map(f =>
        f.key === 'amount' ? { ...f, kind: 'duration' } : f
      )
    )
  );
  t.not(
    original,
    binding(
      schema.fields.map(f => (f.key === 'code' ? { ...f, key: 'next' } : f))
    )
  );
  t.not(
    original,
    binding(
      schema.fields.map(f =>
        f.key === 'phase' ? { ...f, options: ['new', 'stopped'] } : f
      )
    )
  );
});

test('the external submission route is installed exactly once on HTTP APIs, separate from sync and queue workers', t => {
  for (const flavor of [
    Flavor.AllInOne,
    Flavor.Worker,
    Flavor.Front,
    Flavor.Sync,
    Flavor.Graphql,
    Flavor.Renderer,
  ]) {
    const env = new Env();
    env.FLAVOR = flavor;
    const { imports } = buildAppModule(env);
    t.is(
      imports?.filter(dep => dep === ExtensionSubmissionModule).length,
      [Flavor.AllInOne, Flavor.Graphql].includes(flavor) ? 1 : 0,
      flavor
    );
  }
});
test('submission definitions require a bounded explicit audience with an exact invitation when requested', t => {
  const { config } = fixture();
  const draft = { ...config, type: 'entry' };
  t.true(submissionDraft.safeParse(draft).success);
  const inviteEmail = 'visitor@example.invalid';
  t.true(
    submissionDraft.safeParse({ ...draft, audience: 'invited', inviteEmail })
      .success
  );
  for (const edit of [
    { audience: undefined },
    { audience: 'invited' },
    { inviteEmail },
    { audience: 'invited', inviteEmail: 'not-email' },
    { fields: ['title', 'title'] },
    { limit: 0 },
    { limit: 1001 },
    { owner: 'other' },
  ])
    t.false(submissionDraft.safeParse({ ...draft, ...edit }).success);
  const now = Date.now();
  t.false(fitsSubmission(schema, { ...config, expiresAt: now }, now));
  t.false(
    fitsSubmission(
      schema,
      { ...config, expiresAt: now + submissionLife + 1 },
      now
    )
  );
  t.true(
    fitsSubmission(schema, { ...config, expiresAt: now + submissionLife }, now)
  );
});
test('submission fields exclude protected and unique values, references, attachments, incorrect defaults and unapproved transitions', t => {
  const { rights, meta, config } = fixture();
  t.deepEqual(generatedSubmissionFields(schema), ['code']);
  t.true(mayEnableSubmission(rights(), config));
  for (const field of ['code', 'asset', 'private', 'unknown', 'parent'])
    t.false(
      fitsSubmission(schema, { ...config, fixed: {}, fields: ['title', field] })
    );
  const invalidFixed: RecordValues[] = [
    { private: 'true' },
    { phase: 'done' },
    { code: 'manual' },
    { amount: 1 },
    { asset: randomUUID() },
    { parent: randomUUID() },
  ];
  for (const fixed of invalidFixed)
    t.false(fitsSubmission(schema, { ...config, fixed }));
  t.false(fitsSubmission(schema, { ...config, fields: ['amount'] }));
  meta.policy.restrictions.push({
    type: 'entry',
    field: 'amount',
    roles: ['managers'],
  });
  t.false(mayEnableSubmission(rights(), config));
  meta.policy.restrictions = [];
  meta.policy.roles[0].actions = ['administer', 'create', 'view'];
  t.false(mayEnableSubmission(rights(), config));
});
test('the public body never accepts other destinations, uploads, nested content, lookup operations or writes over 16 KiB', t => {
  const body = {
    endpoint: randomUUID(),
    deliveryId: randomUUID(),
    fields: { title: 'سلام' },
  };
  t.true(submissionBody.safeParse(body).success);
  for (const edit of [
    { workspaceId: 'other' },
    { type: 'other' },
    { method: 'read' },
    { id: randomUUID() },
    { accountId: 'actor' },
    { attachments: [] },
    { fields: {} },
    { fields: { file: { name: 'item' } } },
    { fields: { file: null } },
    {
      fields: Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => ['text' + i, 'a'.repeat(4096)])
      ),
    },
  ])
    t.false(submissionBody.safeParse({ ...body, ...edit }).success);
});
test('management lists expose no invitation or protected constants and reflect authority changes and exhaustion', t => {
  const { config, rights, meta } = fixture();
  const endpoint = randomUUID();
  const invite = 'visitor@example.invalid';
  const row: StoredSubmission = {
    endpoint,
    version: randomUUID(),
    scope: scopeFor(rights()),
    invite: invitationDigest(endpoint, invite),
    accepted: 0,
    config: { ...config, audience: 'invited' },
    expires: new Date(config.expiresAt),
  };
  const summary = endpointSummary(row, rights());
  t.true(summary.active);
  t.false(JSON.stringify(summary).includes(invite));
  t.false(JSON.stringify(summary).includes('private'));
  t.is(row.invite, invitationDigest(endpoint, invite.toUpperCase()));
  t.not(row.invite, invitationDigest(randomUUID(), invite));
  t.false(endpointSummary({ ...row, accepted: config.limit }, rights()).active);
  meta.policyVersion = randomUUID();
  t.false(endpointSummary(row, rights()).active);
});
test('route failures are generic and invalid wire types, extra queries and oversized bodies never reach record processing', async t => {
  let calls = 0;
  const controller = new ExtensionSubmissionController({
    submit: async () => {
      calls++;
      throw new Error('Private state');
    },
  } as unknown as SubmissionIntake);
  const response = {
    setHeader() {},
    status(code: number) {
      t.is(code, 400);
      return this;
    },
    json(body: unknown) {
      t.deepEqual(body, { accepted: false });
    },
  };
  const request = { is: () => true, rawBody: Buffer.from('{}'), query: {} };
  for (const edit of [
    { query: { read: 'one' } },
    { is: () => false },
    { rawBody: Buffer.alloc(16385) },
    { rawBody: undefined },
  ])
    await controller.receive(
      { ...request, ...edit } as never,
      response as never,
      {}
    );
  t.is(calls, 0);
  await controller.receive(request as never, response as never, {});
  t.is(calls, 1);
});
test('fixed and generated submission fields require automation permission even for an authorized human writer', t => {
  for (const field of ['private', 'code']) {
    const { meta, config, rights } = fixture();
    meta.policy.roles.push({ key: 'writers', actions: ['view', 'create'] });
    meta.policy.bindings.push({ native: 'admin', role: 'writers' });
    meta.policy.restrictions.push({ type: 'entry', field, roles: ['writers'] });
    const restricted = rights();
    t.true(restricted.can('automate'));
    t.true(restricted.can('view', undefined, field));
    t.true(restricted.can('create', undefined, field));
    t.false(restricted.can('automate', undefined, field));
    t.false(mayEnableSubmission(restricted, config));
    meta.policy.roles[1].actions.push('automate');
    t.true(mayEnableSubmission(rights(), config));
  }
});
