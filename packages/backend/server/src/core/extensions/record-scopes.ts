import { hierarchyDepth } from '@affine/realtime/record-hierarchy';
import type {
  Enrollment,
  RecordData,
  RecordIdentity,
  RecordType,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { Allocation } from './record-counters';

export type ScopeSelection =
  | 'usage'
  | { type: string; id: string; readOnly: boolean };
type Assignment = {
  key: string | null;
  parent: string | null;
  revision?: string;
  allocation?: Allocation | null;
};
type Lineage = { key: string; path: readonly string[] };
type Table = ReadonlyMap<string, Assignment>;

// Only scope keys, parent IDs and server allocations enter this index. The
// authorization row is locked before the snapshot and until the last write.
// Ordinary references never participate, including references to this type.
export class ScopeDirectory {
  private tables = new Map<string, Table>();
  private readonly cache = new Map<string, Map<string, Lineage | null>>();
  affected: readonly string[] = [];
  moved = false;
  revision = 0;

  static async load(
    tx: Transaction,
    { workspaceId: w, extensionId: e }: RecordIdentity,
    enrollment: Enrollment,
    selection?: ScopeSelection
  ) {
    const directory = new ScopeDirectory();
    // A flat lookup only needs its own assignment. Writes involving
    // uniqueness or related checks may also depend on hidden records.
    const point = typeof selection === 'object' ? selection : undefined;
    const schema =
      point && enrollment.definitions.find(d => d.type === point.type);
    const single =
      point &&
      schema &&
      !schema.scope?.inherit &&
      !schema.fields.some(f => f.targetType) &&
      (point.readOnly ||
        (!schema.checks?.rules.length && !schema.fields.some(f => f.unique)))
        ? point
        : undefined;
    // Aggregate permissions ask if *all* rows are visible. With flat scopes
    // and no individual exceptions, every row in a key gives the same answer.
    const usage =
      selection === 'usage' &&
      !enrollment.definitions.some(d => d.scope?.inherit) &&
      !enrollment.policy.restrictions.some(rule => rule.record);
    const declared = enrollment.definitions.flatMap(d =>
      d.scope
        ? [
            {
              type_id: d.type,
              label: d.scope.field,
              parent: d.scope.inherit ? d.hierarchy?.parent : null,
            },
          ]
        : []
    );
    if (!declared.length) return directory;
    const tables = new Map<string, Map<string, Assignment>>();
    for (const spec of declared) tables.set(spec.type_id, new Map());
    const rows = await tx.$queryRaw<
      (Assignment & { type_id: string; id: string })[]
    >`
      SELECT r.type_id, r.fields->>s.label AS key,
             ${
               usage
                 ? Prisma.sql`min(r.record_id::text) AS id, NULL::text AS parent`
                 : Prisma.sql`r.record_id AS id, r.fields->>s.parent AS parent, r.revision, r.counter_assignment AS allocation`
             }
      FROM extension_records r
      INNER JOIN jsonb_to_recordset(${JSON.stringify(declared)}::jsonb)
        AS s(type_id text, label text, parent text) ON s.type_id=r.type_id
      WHERE r.workspace_id=${w} AND r.extension_id=${e}
        ${single ? Prisma.sql`AND r.type_id=${single.type} AND r.record_id=${single.id}::uuid` : Prisma.empty}
        ${usage ? Prisma.sql`GROUP BY r.type_id,r.fields->>s.label` : Prisma.empty}`;
    for (const row of rows)
      tables.get(row.type_id)?.set(row.id, {
        key: row.key,
        parent: row.parent,
        revision: row.revision,
        allocation: row.allocation,
      });
    directory.tables = tables;
    return directory;
  }

  /** Recheck and project each flat result through ordinary RecordRights.
   * This page is never used to decide uniqueness, moves or other writes. */
  static page(
    schema: RecordType,
    rows: {
      record_id: string;
      fields: unknown;
      counter_assignment?: Allocation | null;
    }[]
  ) {
    const directory = new ScopeDirectory();
    const scope = schema.scope;
    if (!scope || scope.inherit) throw new Error('Expected flat scope');
    directory.tables.set(
      schema.type,
      new Map(
        rows.map(row => {
          const key = (row.fields as Record<string, unknown>)[scope.field];
          return [
            row.record_id,
            {
              key: typeof key === 'string' ? key : null,
              parent: null,
              allocation: row.counter_assignment,
            },
          ];
        })
      )
    );
    return directory;
  }

  ids(type: string) {
    return [...(this.tables.get(type)?.keys() ?? [])];
  }

  has(type: string, id: string) {
    return !!this.tables.get(type)?.has(id);
  }

  resolve(type: string, id: string): Lineage | null {
    const rows = this.tables.get(type);
    if (!rows) return null;
    const memo = this.cache.get(type) ?? new Map<string, Lineage | null>();
    this.cache.set(type, memo);
    if (memo.has(id)) return memo.get(id) ?? null;
    const visited = new Set<string>();
    let cursor = id;
    while (visited.size <= hierarchyDepth && !visited.has(cursor)) {
      visited.add(cursor);
      const node = rows.get(cursor);
      if (!node) break;
      if (!node.parent) {
        if (!node.key) break;
        const value = { key: node.key, path: [...visited] };
        memo.set(id, value);
        return value;
      }
      if (node.key !== null) break;
      cursor = node.parent;
    }
    memo.set(id, null);
    return null;
  }

  // A scoped write can only affect the root being changed and its descendants.
  // Build an isolated candidate before checking both sides of every such move.
  propose(schema: RecordType, row: Pick<RecordData, 'id' | 'values'>) {
    const { scope, type } = schema;
    if (!scope) return;
    const current = this.tables.get(type);
    if (!current) return;
    const key = row.values[scope.field];
    const parent =
      scope.inherit && schema.hierarchy
        ? row.values[schema.hierarchy.parent]
        : undefined;
    if (
      (key !== undefined && typeof key !== 'string') ||
      (parent !== undefined && typeof parent !== 'string') ||
      (key === undefined) === (parent === undefined)
    )
      return;
    const prior = current.get(row.id);
    const value = {
      key: key ?? null,
      parent: parent ?? null,
      allocation: prior?.allocation,
    };
    if (prior && prior.key === value.key && prior.parent === value.parent)
      return { next: this, affected: [] as string[] };
    const next = new ScopeDirectory();
    next.moved = this.moved || !!prior;
    next.tables = new Map(this.tables);
    next.tables.set(type, new Map(current).set(row.id, value));
    const affected = [row.id];
    if (prior && scope.inherit) {
      const children = new Map<string, string[]>();
      for (const [id, node] of current) {
        if (!node.parent) continue;
        const list = children.get(node.parent) ?? [];
        list.push(id);
        children.set(node.parent, list);
      }
      const visited = new Set<string>();
      // The iterator also visits children enqueued at the end of the list.
      for (const id of affected) {
        if (visited.has(id)) return;
        visited.add(id);
        for (const child of children.get(id) ?? []) affected.push(child);
      }
    }
    next.affected = affected;
    return { next, affected };
  }

  placement(type: string, id: string) {
    const chain = this.resolve(type, id);
    if (!chain) return;
    const rows = this.tables.get(type);
    return chain.path.map(k => [k, rows?.get(k)?.revision, chain.key] as const);
  }

  withTombstones(
    type: string,
    removed: { id: string; parent: string | null; key: string | null }[]
  ) {
    const copy = new ScopeDirectory();
    copy.tables = new Map(this.tables);
    const rows = new Map(this.tables.get(type));
    for (const { id, parent, key } of removed) {
      if (key && !rows.has(id))
        rows.set(id, { parent, key: parent ? null : key });
    }
    copy.tables.set(type, rows);
    return copy;
  }

  // A receipt returns only the caller's prior result. For a removed ID the
  // live directory no longer has a path. Reconstruct only that membership in
  // a private copy and require surviving ancestors to occupy the same path.
  forReceipt(previous: { type: string; id: string; lineage: Lineage }[]) {
    const copy = new ScopeDirectory();
    copy.tables = new Map(this.tables);
    for (const { type, id, lineage } of previous) {
      const rows = copy.tables.get(type);
      if (!rows || rows.has(id) || lineage.path[0] !== id) return;
      const parent = lineage.path[1] ?? null;
      copy.tables.set(
        type,
        new Map(rows).set(id, { parent, key: parent ? null : lineage.key })
      );
    }
    for (const { type, id, lineage } of previous) {
      const actual = copy.resolve(type, id);
      if (
        !actual ||
        actual.key !== lineage.key ||
        actual.path.length !== lineage.path.length ||
        actual.path.some((value, n) => value !== lineage.path[n])
      )
        return;
    }
    return copy;
  }

  // Bind every original descendant and its revision when a reviewed write
  // can transfer inherited access. Sort IDs independently of SQL row order.
  subtree(type: string, root: string) {
    const rows = this.tables.get(type);
    if (!rows?.has(root)) return [];
    return this.ids(type)
      .filter(id => this.resolve(type, id)?.path.includes(root))
      .sort()
      .map(id => [id, rows.get(id)?.revision]);
  }

  original(type: string, id: string) {
    return this.tables.get(type)?.get(id)?.allocation;
  }

  assign(type: string, id: string, allocation: Allocation) {
    const rows = this.tables.get(type);
    const row = rows?.get(id);
    if (
      !row ||
      row.allocation ||
      this.resolve(type, id)?.key !== allocation.scope
    )
      throw new Error('Invalid counter placement');
    this.tables = new Map(this.tables).set(
      type,
      new Map(rows).set(id, { ...row, allocation })
    );
  }

  remove(type: string, id: string) {
    const rows = this.tables.get(type);
    if (!rows?.has(id)) return;
    const updated = new Map(rows);
    updated.delete(id);
    this.tables = new Map(this.tables).set(type, updated);
    this.cache.clear();
    this.revision++;
  }

  adopt(other: ScopeDirectory) {
    if (other === this) return;
    this.tables = other.tables;
    this.cache.clear();
    this.moved = other.moved;
    this.revision++;
  }

  // Savepoint rollback must discard staged access as well as database state.
  checkpoint() {
    const { tables, moved } = this;
    return () => {
      this.tables = tables;
      this.moved = moved;
      this.cache.clear();
      this.revision++;
    };
  }
}
