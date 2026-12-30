import {
  expressionScope,
  queryFields,
  type RecordExpression,
  type RecordQuery,
  type RecordStep,
} from '@affine/realtime/record-query';
import type { RecordType } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import { forbidden, type RecordRights } from './permissions';
import { scopeOf } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;
type Mode = 'query' | 'export' | 'view' | 'share' | 'history';
class Rejected extends Error {
  constructor(readonly result: typeof invalid | typeof forbidden) {
    super(result.code);
  }
}

function includesText(key: string, value: string) {
  return Prisma.sql`strpos(lower(fields->>${key}::text),lower(${value}::text))>0`;
}

// JSON containment uses the GIN index. Typed range comparisons use JSONB
// numbers or ISO calendar dates. Search strings are literal, never patterns.
function predicates(q: RecordQuery, schema: RecordType) {
  const parts: Prisma.Sql[] = [];
  for (const f of q.filters ?? []) {
    if (f.op === 'empty') {
      parts.push(Prisma.sql`(fields->${f.field}::text) IS NULL`);
    } else if (f.op === 'eq' || f.op === 'contains') {
      if (
        f.op === 'contains' &&
        schema.fields.find(s => s.key === f.field)?.kind !== 'choices'
      ) {
        parts.push(includesText(f.field, f.value));
      } else {
        const value = f.op === 'contains' ? [f.value] : f.value;
        parts.push(
          Prisma.sql`fields @> ${JSON.stringify({ [f.field]: value })}::jsonb`
        );
      }
    } else {
      const op = {
        lt: Prisma.sql`<`,
        lte: Prisma.sql`<=`,
        gt: Prisma.sql`>`,
        gte: Prisma.sql`>=`,
      }[f.op];
      parts.push(
        Prisma.sql`(fields->${f.field}::text) ${op} ${JSON.stringify(f.value)}::jsonb`
      );
    }
  }
  const search = q.search;
  if (search)
    parts.push(
      Prisma.sql`(${Prisma.join(
        search.fields.map(k => includesText(k, search.text)),
        ' OR '
      )})`
    );
  return parts;
}

// A single bound value per predicate keeps scoped exceptions independent
// of PostgreSQL's parameter count, even for thousands of denied records.
export function uuidSet(ids: readonly string[]) {
  return Prisma.sql`SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)`;
}

function excluded(...groups: (readonly string[])[]) {
  const values = [...new Set(groups.flat())];
  return values.length
    ? Prisma.sql`record_id NOT IN (${uuidSet(values)})`
    : undefined;
}

// Run the query only after resolving all fields and steps, including the
// operands of every NOT and the branches of OR that may never match.
export function queryPlan(
  q: RecordQuery,
  root: RecordRights,
  mode: Mode = 'query',
  flatSelection?: Prisma.Sql
) {
  const types = new Set([root.schema.type]);
  const actions =
    mode === 'share'
      ? (['view', 'share'] as const)
      : mode === 'history'
        ? (['view', 'history'] as const)
        : (['view'] as const);
  const saving = mode === 'view' || mode === 'share';
  const scope = (r: RecordRights) =>
    scopeOf({ ...r.identity, type: r.schema.type });
  function requireField(r: RecordRights, field?: string) {
    if (actions.some(action => !r.can(action, undefined, field)))
      throw new Rejected(forbidden);
  }
  function related(type: string) {
    if (!root.enrollment.definitions.some(d => d.type === type))
      throw new Rejected(invalid);
    const r = root.related(type);
    requireField(r);
    types.add(type);
    return r;
  }

  function expression(r: RecordRights, e: RecordExpression): Prisma.Sql {
    switch (e.op) {
      case 'and':
      case 'or':
        return Prisma.sql`(${Prisma.join(
          e.terms.map(term => expression(r, term)),
          e.op === 'and' ? ' AND ' : ' OR '
        )})`;
      case 'not':
        return Prisma.sql`NOT (${expression(r, e.term)})`;
      case 'id':
        return Prisma.sql`record_id=${e.value}::uuid`;
      case 'exists':
        return path(r, e);
      default: {
        const [predicate] = predicates({ filters: [e] }, r.schema);
        // Missing cells make every ordinary leaf false. Only 'empty'
        // succeeds on absence. Boolean negation is always two-valued.
        return Prisma.sql`coalesce((${predicate}),false)`;
      }
    }
  }

  function path(r: RecordRights, { path: p, where }: RecordStep): Prisma.Sql {
    // Historical state of relationship edges isn't in the row journal.
    if (mode === 'history') throw new Rejected(invalid);
    const target = p.kind === 'hierarchy' ? r : related(p.type);
    const matches = Prisma.sql`SELECT record_id FROM extension_records WHERE ${compile(target, { where })}`;
    if (p.kind === 'edge') {
      const owner = related(p.owner);
      const edge = owner.schema.relationships?.find(item => item.key === p.key);
      const forward = p.direction === 'forward';
      const source = forward ? r : target;
      const dest = forward ? target : r;
      if (
        !edge ||
        edge.fromType !== source.schema.type ||
        edge.toType !== dest.schema.type
      )
        throw new Rejected(invalid);
      const here = forward ? Prisma.sql`source_id` : Prisma.sql`target_id`;
      const there = forward ? Prisma.sql`target_id` : Prisma.sql`source_id`;
      return Prisma.sql`record_id IN (SELECT ${here} FROM extension_record_edges
        WHERE ${scope(owner)} AND relation_id=${p.key}
        AND source_type=${edge.fromType} AND target_type=${edge.toType}
        AND ${there} IN (${matches}))`;
    }
    const forward = p.direction === 'forward' || p.direction === 'ancestors';
    const source = forward ? r : target;
    const dest = forward ? target : r;
    const key = p.kind === 'hierarchy' ? r.schema.hierarchy?.parent : p.field;
    if (
      !key ||
      !source.schema.fields.some(
        f => f.key === key && f.targetType === dest.schema.type
      )
    )
      throw new Rejected(invalid);
    requireField(source, key);
    const from = forward ? Prisma.sql`record_id` : Prisma.sql`target_id`;
    const to = forward ? Prisma.sql`target_id` : Prisma.sql`record_id`;
    const allowed = [
      scope(source),
      Prisma.sql`field_id=${key}`,
      Prisma.sql`target_type=${dest.schema.type}`,
    ];
    const hide = excluded(source.excluded(), source.excluded('view', key));
    if (hide) allowed.push(hide);
    const blocked = dest.excluded();
    if (blocked.length)
      allowed.push(Prisma.sql`target_id NOT IN (${uuidSet(blocked)})`);
    const included = Prisma.join(allowed, ' AND ');
    if (p.kind === 'reference') {
      return Prisma.sql`record_id IN (SELECT ${from} FROM extension_record_references
        WHERE ${included} AND ${to} IN (${matches}))`;
    }
    // Compute a bounded frontier once for the whole type. The stored
    // hierarchy is acyclic. UNION deduplicates common ancestors per level.
    return Prisma.sql`record_id IN (
      WITH RECURSIVE links AS MATERIALIZED (
        SELECT ${from} AS local_id,${to} AS remote_id
        FROM extension_record_references WHERE ${included}
      ), walk(id,level) AS (
        SELECT local_id,1 FROM links WHERE remote_id IN (${matches})
        UNION
        SELECT links.local_id,walk.level+1 FROM links JOIN walk ON links.remote_id=walk.id
          WHERE walk.level<${p.depth}
      ) SELECT id FROM walk)`;
  }

  function compile(r: RecordRights, query: RecordQuery): Prisma.Sql {
    const keys = queryFields(r.schema, query);
    if (!keys) throw new Rejected(invalid);
    requireField(r);
    const parts = [scope(r)];
    const selection = expressionScope(query.where);
    const fields = new Set(keys);
    for (const step of selection.paths) {
      // A forward reference is part of this row. Its target is checked
      // separately inside the subquery, so hidden and absent paths agree.
      const p = step.path;
      if (p.kind === 'reference' && p.direction === 'forward')
        fields.add(p.field);
      if (
        p.kind === 'hierarchy' &&
        p.direction === 'ancestors' &&
        r.schema.hierarchy
      )
        fields.add(r.schema.hierarchy.parent);
    }
    const checks: (readonly string[])[] = [];
    for (const action of actions) {
      if (action !== 'share') checks.push(r.excluded(action));
      for (const key of fields) {
        if (!r.schema.fields.some(f => f.key === key))
          throw new Rejected(invalid);
        if (!r.can(action, undefined, key)) throw new Rejected(forbidden);
        if (action !== 'share') checks.push(r.excluded(action, key));
      }
      if (saving) {
        if (selection.ids.some(id => !r.can(action, id)))
          throw new Rejected(forbidden);
        for (const f of [...(query.filters ?? []), ...selection.filters]) {
          if (
            f.op === 'eq' &&
            typeof f.value === 'string' &&
            !r.canSeeValue(f.field, { [f.field]: f.value }, action)
          )
            throw new Rejected(forbidden);
        }
      }
    }
    if (flatSelection && root === r && mode === 'query') {
      parts.push(flatSelection);
    } else {
      const active = r.activeIds();
      if (active) parts.push(Prisma.sql`record_id IN (${uuidSet(active)})`);
    }
    const hide = excluded(...checks);
    if (hide) parts.push(hide);
    for (const key of keys) {
      const type = r.schema.fields.find(f => f.key === key)?.targetType;
      if (!type) continue;
      const target = related(type);
      const hidden = [...new Set(actions.flatMap(a => target.excluded(a)))];
      const available = target.activeIds();
      if (available)
        parts.push(
          Prisma.sql`((fields->>${key}::text) IS NULL OR (fields->>${key}::text)::uuid IN (${uuidSet(available)}))`
        );
      if (hidden.length)
        parts.push(
          Prisma.sql`((fields->>${key}::text) IS NULL OR (fields->>${key}::text)::uuid NOT IN (${uuidSet(hidden)}))`
        );
    }
    parts.push(...predicates(query, r.schema));
    if (query.where) parts.push(expression(r, query.where));
    return Prisma.join(
      parts.map(part => Prisma.sql`(${part})`),
      ' AND '
    );
  }

  try {
    if (mode === 'export') {
      // A full archive must include all fields, references and records.
      for (const action of ['view', 'export'] as const) {
        if (
          !root.can(action) ||
          root.excluded(action).length ||
          root.schema.fields.some(
            f =>
              !root.can(action, undefined, f.key) ||
              root.excluded(action, f.key).length ||
              (f.targetType &&
                (!root.related(f.targetType).can(action) ||
                  root.related(f.targetType).excluded(action).length))
          )
        )
          throw new Rejected(forbidden);
      }
    }
    return { where: compile(root, q), types };
  } catch (error) {
    if (error instanceof Rejected) return error.result;
    throw error;
  }
}
