import { createHash, randomUUID } from 'node:crypto';

import {
  maxSavedViews,
  projectView,
  savedView,
  type StoredView,
  type ViewApply,
  viewApply,
  type ViewDefinition,
  viewFields,
  type ViewReply,
  type ViewRequest,
  viewRequest,
} from '@affine/realtime/record-views';
import { recordType, sameDefinition } from '@affine/realtime/records';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RealtimeRegistry } from '../realtime/registry';
import { ExtensionAuthority, identityOf, type Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import { queryRecords } from './record-query';
import { queryPlan } from './record-query-plan';
import { scopeOf } from './record-store';

type Result = ViewReply['result'];
type Target = Omit<ViewRequest, 'task'>;
type Row = {
  id: string;
  owner: string;
  version: string;
  schemaVersion: number;
  shared: boolean;
  selected: boolean;
  definition: unknown;
};
const invalid = { status: 'error', code: 'invalid' } as const;
const missing = { status: 'error', code: 'not_found' } as const;
const conflict = { status: 'error', code: 'conflict' } as const;

/** A view contains its own literal predicates. Checking the query only
 * after returning those predicates would disclose restricted fields and
 * referenced IDs. A hidden view is absent from both listing and links. */
export function mayUseView(
  rights: RecordRights,
  definition: ViewDefinition,
  publishing = false
) {
  const keys = viewFields(rights.schema, definition);
  if (
    !keys ||
    !(
      'where' in
      queryPlan(definition.query, rights, publishing ? 'share' : 'view')
    )
  )
    return false;
  const actions = publishing
    ? (['view', 'share'] as const)
    : (['view'] as const);
  for (const action of actions) {
    for (const key of keys) {
      if (!rights.can(action, undefined, key)) return false;
      const target = rights.schema.fields.find(
        item => item.key === key
      )?.targetType;
      if (target && !rights.related(target).can(action)) return false;
    }
    for (const filter of definition.query.filters ?? []) {
      if (filter.op !== 'eq' || typeof filter.value !== 'string') continue;
      if (
        !rights.canSeeValue(
          filter.field,
          { [filter.field]: filter.value },
          action
        )
      )
        return false;
    }
  }
  return true;
}

function visible(row: Row, rights: RecordRights): StoredView | undefined {
  if (!row.shared && row.owner !== rights.identity.accountId) return;
  if (row.schemaVersion !== rights.schema.version) return;
  const value = savedView.safeParse({
    id: row.id,
    version: row.version,
    definition: row.definition,
  });
  if (!value.success) return;
  const { definition } = value.data;
  if (
    definition.default !== row.selected ||
    (definition.visibility === 'shared') !== row.shared ||
    !mayUseView(rights, definition)
  )
    return;
  return value.data;
}

async function act(
  tx: Transaction,
  scope: Target,
  request: ViewRequest | ViewApply,
  rights: RecordRights,
  connection: string,
  authority: ExtensionAuthority
): Promise<Result> {
  const { accountId, workspaceId, extensionId, type } = scope;
  const { task } = request;
  const where = scopeOf(scope);
  const writing = task.action === 'plan' || task.action === 'commit';
  const [info] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${where}
    ${writing ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  if (!info) return missing;
  const stored = recordType.safeParse(info.definition);
  if (!stored.success || !sameDefinition(stored.data, rights.schema))
    return version;
  const key =
    task.action === 'get' || task.action === 'open' ? task.id : undefined;
  const rows = await tx.$queryRaw<Row[]>`
    SELECT view_id AS id, owner_id AS owner, revision AS version,
      schema_version AS "schemaVersion", shared, is_default AS selected, definition
    FROM extension_record_views WHERE ${where} AND (shared OR owner_id=${accountId})
    ${key ? Prisma.sql`AND view_id=${key}::uuid` : Prisma.empty}
    ORDER BY shared ASC,is_default DESC,view_id ASC LIMIT ${maxSavedViews * 2 + 1}`;
  if (rows.length > maxSavedViews * 2) return limit;
  if (task.action === 'list') {
    const views = rows.flatMap(row => visible(row, rights) ?? []);
    return { status: 'list', views };
  }
  if (task.action === 'get' || task.action === 'open') {
    const view = rows[0] && visible(rows[0], rights);
    if (!view || view.id !== task.id) return missing;
    if (task.action === 'get') return { status: 'view', view };
    if (task.expected && view.version !== task.expected) return stale;
    const result = await queryRecords(
      tx,
      {
        ...scope,
        task: {
          action: 'query',
          spec: { ...view.definition.query, ...task.page },
        },
      },
      rights
    );
    if (result.status === 'error') return result;
    if (result.status !== 'page') return invalid;
    const { status: _status, ...page } = result;
    return { status: 'opened', view, page: projectView(page, view.definition) };
  }
  const { change } = task;
  const { id, expected, definition } = change;
  const shared = change.visibility === 'shared';
  const row = rows.find(item => item.id === id);
  if (expected === null && row) return conflict;
  const before = row ? visible(row, rights) : null;
  if (expected && (!row || !before || row.shared !== shared)) return missing;
  if (before?.version !== (expected ?? undefined)) return stale;
  const action = !definition ? 'delete' : expected ? 'change' : 'create';
  if (
    !rights.can(action) ||
    (shared && !rights.can('share')) ||
    (row && row.owner !== accountId && !rights.can('administer'))
  )
    return forbidden;
  if (definition) {
    if (!viewFields(rights.schema, definition)) return invalid;
    if (!mayUseView(rights, definition, shared)) return forbidden;
    const others = rows.filter(
      item => item.shared === shared && item.id !== id
    );
    if (others.length >= maxSavedViews) return limit;
    if (definition.default && others.some(item => item.selected))
      return conflict;
  }

  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'view',
        rights.identity,
        scope.authority.enrollmentId,
        scope.authority.policyVersion,
        type,
        scope.version,
        change,
      ])
    )
    .digest('hex');
  if (task.action === 'plan') {
    const deadline = Math.min(Date.now() + 120000, rights.until);
    const review = authority.reserve(
      connection,
      rights.access.generation,
      digest,
      deadline
    );
    if (!review) return limit;
    return {
      status: 'review',
      review,
      before: before ?? null,
      validFor: Math.max(0, deadline - Date.now()),
    };
  }
  if (!('review' in request)) return forbidden;
  const expires = authority.consume(
    connection,
    rights.access.generation,
    digest,
    request.review
  );
  if (!expires) return stale;
  const revision = randomUUID();
  if (!definition) {
    const count = await tx.$executeRaw`
      DELETE FROM extension_record_views WHERE ${where}
      AND view_id=${id}::uuid AND revision=${expected}::uuid`;
    if (count !== 1) return stale;
  } else if (expected) {
    const count = await tx.$executeRaw`
      UPDATE extension_record_views SET revision=${revision}::uuid, is_default=${definition.default},
        definition=${JSON.stringify(definition)}::jsonb, updated_at=now()
      WHERE ${where} AND view_id=${id}::uuid AND revision=${expected}::uuid`;
    if (count !== 1) return stale;
  } else {
    const count = await tx.$executeRaw`
      INSERT INTO extension_record_views (workspace_id,extension_id,type_id,view_id,
        owner_id,revision,shared,is_default,schema_version,definition)
      VALUES (${workspaceId},${extensionId},${type},${id}::uuid,${accountId},
        ${revision}::uuid,${shared},${definition.default},${scope.version},${JSON.stringify(definition)}::jsonb)
      ON CONFLICT DO NOTHING`;
    if (count !== 1) return conflict;
  }
  // An expired review cannot leave a durable write, even if SQL was delayed.
  authority.checkDeadline(expires);
  return definition
    ? { status: 'saved', view: { id, version: revision, definition } }
    : { status: 'removed', id };
}

@Injectable()
export class WorkspaceRecordViews implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.views',
      input: viewRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.views.apply',
      input: viewApply,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }

  async run(
    actor: string,
    input: ViewRequest | ViewApply,
    connection?: string
  ): Promise<ViewReply> {
    const { type, version, authority } = input;
    const scope = { ...identityOf(input), type, version, authority };
    const result = await this.authority.run<Result>(
      actor,
      input,
      connection,
      (tx, rights) =>
        connection
          ? act(tx, scope, input, rights, connection, this.authority)
          : Promise.resolve(forbidden)
    );
    return { ...scope, result };
  }
}
