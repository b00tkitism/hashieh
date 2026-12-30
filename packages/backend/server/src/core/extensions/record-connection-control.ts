import { createHash } from 'node:crypto';

import {
  type ConnectionApply,
  connectionLifetime,
  type ConnectionProfile,
  type ConnectionReply,
  type ConnectionRequest,
} from '@affine/realtime/record-connection';

import {
  type ExtensionAuthority,
  identityOf,
  scopeFor,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import { approvalExpiry, serviceInputs } from './record-authorization-inputs';
import { progress } from './record-connection-bindings';
import {
  profileHash,
  publicProfile,
  readProfiles,
} from './record-connection-profiles';
import { reconcile } from './record-connection-resolve';
import {
  accepts,
  accountable,
  activeConnection,
  activeSchema,
  connections,
  health,
  matches,
  publicState,
  publishConnection,
} from './record-connection-store';
import type { ExtensionRecords } from './records';

type Result = ConnectionReply['result'];
type Request = ConnectionRequest | ConnectionApply;

async function receipts(
  tx: Transaction,
  rights: RecordRights,
  task: Extract<ConnectionRequest['task'], { action: 'connection-receipts' }>
): Promise<Result> {
  const { id, before, first } = task;
  const source = await activeConnection(tx, rights, id);
  if (source.status !== 'active') return source;
  if (!source.row.consent.receive.length) return forbidden;
  const upper = Math.min(
    Number(source.row.incoming_sequence) + 1,
    before ?? Number.MAX_SAFE_INTEGER
  );
  const items = await tx.$queryRaw<
    { eventId: string; sequence: number; at: number }[]
  >`
    SELECT event_id AS "eventId",sequence::float8 AS sequence,
      floor(extract(epoch from received_at)*1000)::float8 AS at
    FROM extension_incoming_events WHERE connection_id=${id}::uuid AND sequence<${upper}
      AND received_at>clock_timestamp() - 30 * interval '24 hours'
      ORDER BY sequence DESC LIMIT ${first + 1}`;
  if (items.length > first) {
    items.pop();
    return {
      status: 'receipts',
      id,
      items,
      next: items[items.length - 1].sequence,
    };
  }
  return { status: 'receipts', id, items };
}

async function manage(
  tx: Transaction,
  rights: RecordRights,
  authority: ExtensionAuthority,
  input: Request,
  connection: string,
  records?: ExtensionRecords
): Promise<Result> {
  if (!accountable(rights)) return forbidden;
  const { task } = input;
  if (task.action === 'connection-receipts')
    return await receipts(tx, rights, task);
  if (task.action === 'connection-progress') {
    const source = await activeConnection(tx, rights, task.id);
    return source.status === 'active'
      ? progress(tx, rights, source.row, task)
      : source;
  }
  if (
    task.action === 'connection-reconcile-plan' ||
    task.action === 'connection-reconcile-apply'
  ) {
    if (!records) return unavailable;
    return reconcile(
      tx,
      rights,
      authority,
      connection,
      records,
      task.step,
      'review' in input ? input.review : undefined
    );
  }
  const current = await activeSchema(tx, rights);
  const configured = await readProfiles();
  const profiles = (configured ?? []).filter(profile =>
    matches(rights, profile)
  );
  if (task.action === 'connection-available') {
    if (!configured) return unavailable;
    if (!current) return version;
    const available = profiles
      .filter(profile => profile.expiresAt > Date.now())
      .map(publicProfile)
      .filter(profile => accepts(rights, profile));
    if (available.length > 32) return limit;
    return { status: 'available', profiles: available };
  }
  if (task.action === 'connection-list') {
    const stored = await connections(tx, rights);
    if (stored.length > 32) return limit;
    const items = stored.map(row =>
      publicState(
        row,
        health(
          rights,
          row,
          profiles.find(item => item.id === row.id),
          current
        )
      )
    );
    return { status: 'list', items };
  }
  const { step } = task;
  const [prior] = await connections(tx, rights, step.id);
  if (step.action === 'link') {
    if (prior) return stale;
    if ((await connections(tx, rights)).length >= 32) return limit;
    // A profile may never move an existing ID between identities.
    const existing =
      await tx.$queryRaw`SELECT 1 FROM extension_record_connections WHERE connection_id=${step.id}::uuid`;
    if (Array.isArray(existing) && existing.length) return forbidden;
  } else if (!prior || prior.revision !== step.revision) return stale;
  const configuredProfile = profiles.find(item => item.id === step.id);
  const before = prior
    ? publicState(prior, health(rights, prior, configuredProfile, current))
    : null;
  let hash: string;
  let after: ConnectionProfile;
  if (step.action === 'revoke') {
    if (!prior || prior.state === 'revoked') return stale;
    hash = prior.profile_hash;
    after = prior.consent;
  } else {
    if (!current) return version;
    if (!configured) return unavailable;
    if (!configuredProfile || !accepts(rights, step)) return forbidden;
    const approved = publicProfile(configuredProfile);
    if (
      !!approved.sync !== !!step.sync ||
      (step.sync &&
        (!step.sync.receive.every(a => approved.sync?.receive.includes(a)) ||
          !step.sync.send.every(a => approved.sync?.send.includes(a))))
    )
      return forbidden;
    // Renewal can narrow a policy, but cannot move retained identities
    // to another enrollment, schema or protocol.
    if (
      prior &&
      (prior.consent.recordScope !== step.recordScope ||
        !!prior.consent.sync !== !!step.sync ||
        (step.sync &&
          (prior.scope.enrollmentId !== rights.enrollment.enrollmentId ||
            prior.scope.version !== rights.schema.version)))
    )
      return forbidden;
    if (
      prior &&
      (approved.account !== prior.consent.account ||
        approved.service !== prior.consent.service)
    )
      return forbidden;
    if (
      step.expiresAt <= Date.now() ||
      step.expiresAt >
        Math.min(
          approved.expiresAt,
          Date.now() + connectionLifetime,
          approvalExpiry(rights, serviceInputs(rights, step.recordScope))
        ) ||
      !step.receive.every(field => approved.receive.includes(field)) ||
      !step.send.every(field => approved.send.includes(field))
    )
      return forbidden;
    const { id, service, account } = approved;
    after = {
      id,
      service,
      account,
      expiresAt: step.expiresAt,
      ...(step.recordScope ? { recordScope: step.recordScope } : {}),
      receive: step.receive,
      send: step.send,
      ...(step.sync ? { sync: step.sync } : {}),
      ...(approved.mapped ? { mapped: true } : {}),
      ...(step.send.length ? { origin: approved.origin } : {}),
    };
    hash = profileHash(configuredProfile);
  }
  const key =
    'connection:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          scopeFor(rights),
          step,
          hash,
          step.action === 'revoke' ? null : before?.next,
        ])
      )
      .digest('hex');
  if (!('review' in input)) {
    const deadline = Math.min(
      rights.until,
      Date.now() + 120000,
      step.action === 'revoke' ? Infinity : step.expiresAt
    );
    const review = authority.reserve(
      connection,
      rights.access.generation,
      key,
      deadline
    );
    if (!review) return limit;
    return {
      status: 'review',
      before,
      after,
      review,
      validFor: Math.max(0, deadline - Date.now()),
    };
  }
  const deadline = authority.consume(
    connection,
    rights.access.generation,
    key,
    input.review
  );
  if (!deadline) return stale;
  const saved = await publishConnection(
    tx,
    rights,
    prior,
    after,
    hash,
    step.action
  );
  authority.checkDeadline(deadline);
  return {
    status: 'saved',
    connection: {
      ...after,
      ...saved,
      next: before?.next ?? 1,
      ...(before?.lastReceivedAt
        ? { lastReceivedAt: before.lastReceivedAt }
        : {}),
      ...(before?.lastSentAt ? { lastSentAt: before.lastSentAt } : {}),
    },
  };
}

export async function handleConnection(
  authority: ExtensionAuthority,
  actor: string,
  input: Request,
  connection?: string,
  records?: ExtensionRecords
): Promise<ConnectionReply> {
  const { type, version, authority: lease } = input;
  const result = connection
    ? await authority.run(actor, input, connection, (tx, rights) =>
        manage(tx, rights, authority, input, connection, records)
      )
    : unavailable;
  return { ...identityOf(input), type, version, authority: lease, result };
}
