import { Prisma, type PrismaClient } from '@prisma/client';

// A source row is held only while expanding it to a bounded list of
// references in PostgreSQL. No channel or remote service runs here. An
// expired worker therefore leaves either its whole source or its receipts.
const changes = Prisma.sql`SELECT o.event_id AS source,e.event_id,e.workspace_id,e.extension_id,e.type_id,
 e.record_id,e.account_id AS actor_id,e.occurred_at AS at,e.action,e.position,e.operation_id,
 NULL::uuid AS effect_id,NULL::uuid AS connection_id
 FROM extension_change_outbox o JOIN extension_record_events e ON e.event_id=o.event_id
 WHERE o.available_at<=now()`;
const effects = Prisma.sql`SELECT x.id AS source,COALESCE(e.event_id,x.id) AS event_id,s.workspace_id,s.extension_id,s.type_id,
 x.record_id,s.owner_id AS actor_id,x.queued_at AS at,'scheduled' AS action,e.position,j.operation_id,
 x.id AS effect_id,x.connection_id
 FROM extension_job_effects x JOIN extension_jobs j ON j.id=x.job_id JOIN extension_schedules s ON s.id=j.schedule_id
 LEFT JOIN extension_record_events e ON e.operation_id=j.operation_id AND e.record_id=x.record_id AND
  e.workspace_id=s.workspace_id AND e.extension_id=s.extension_id AND e.type_id=s.type_id
 WHERE x.state='pending' AND x.available_at<=now() AND j.state='completed'`;
const day = Prisma.sql`(now() AT TIME ZONE 'UTC')::date`;

// An explicit scheduled request owns its destination for this change.
// In particular, never combine a job field list with an automatic route.
const destinations = Prisma.sql`SELECT e.*,r.id AS route_id,r.revision,r.owner_id,
 CASE WHEN r.kind='follow' THEN r.owner_id ELSE r.connection_id::text END AS target_id,
 CASE WHEN r.kind='follow' THEN 'inbox' ELSE 'request' END AS channel
 FROM sources e JOIN extension_record_routes r
 ON r.workspace_id=e.workspace_id AND r.extension_id=e.extension_id AND r.type_id=e.type_id
 AND r.state='active' AND e.action=ANY(r.actions) AND (r.grant_until IS NULL OR r.grant_until>clock_timestamp())
 AND (r.record_id IS NULL OR r.record_id=e.record_id)
 AND (e.position IS NULL OR e.position>r.after_event)
 AND (e.effect_id IS NULL OR e.at>=r.updated_at)
 WHERE e.connection_id IS NULL AND e.at>now() - interval '24 hours'
 AND (e.effect_id IS NULL OR r.kind<>'follow' OR NOT EXISTS(
   SELECT 1 FROM extension_record_events actual WHERE actual.event_id=e.event_id AND actual.action=ANY(r.actions)))
 AND (r.kind='follow' OR NOT EXISTS(
   SELECT 1 FROM extension_incoming_events i WHERE i.connection_id=r.connection_id AND i.operation_id=e.operation_id))
 AND (r.kind='follow' OR NOT EXISTS(
   SELECT 1 FROM extension_jobs j JOIN extension_job_effects x ON x.job_id=j.id
   WHERE j.operation_id=e.operation_id AND x.record_id=e.record_id AND x.connection_id=r.connection_id))
 UNION ALL SELECT e.*,NULL::uuid,NULL::uuid,e.actor_id,e.connection_id::text,'request'
 FROM sources e WHERE e.connection_id IS NOT NULL AND e.at>now() - interval '24 hours'`;

// Calendar arithmetic belongs in UTC, before converting back to an
// instant. A database session's DST change must not move this deadline.
export function nextDeliveryDay(instant: Prisma.Sql) {
  return Prisma.sql`(date_trunc('day',${instant} AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC'`;
}
const defer = nextDeliveryDay(Prisma.sql`now()`);
const processChanges = Prisma.sql`
  postponed AS (UPDATE extension_change_outbox o SET available_at=(${defer})
     FROM postponed_sources p WHERE o.event_id=p.source)
  DELETE FROM extension_change_outbox o USING sources e WHERE o.event_id=e.source
    AND NOT EXISTS(SELECT 1 FROM postponed_sources p WHERE p.source=e.source)`;
const processEffects = Prisma.sql`
  postponed AS (UPDATE extension_job_effects x SET available_at=(${defer})
     FROM postponed_sources p WHERE x.id=p.source)
  UPDATE extension_job_effects x SET state=CASE WHEN e.at<=now() - interval '24 hours' THEN 'expired' ELSE 'expanded' END
   FROM sources e WHERE x.id=e.source AND NOT EXISTS(SELECT 1 FROM postponed_sources p WHERE p.source=e.source)`;

// One transaction pins the source batch and reserves the counter rows in
// workspace order. The second statement sees receipts committed by a worker
// we waited on. Only newly inserted initial deliveries consume a daily slot.
// Walk at most 32 sources, oldest first. Defer a source as a unit and
// let smaller sources in the same batch use the remaining slots.
export async function expandDeliveries(
  db: PrismaClient,
  kind: 'changes' | 'effects'
) {
  const change = kind === 'changes';
  const base = change ? changes : effects;
  const pick = change
    ? Prisma.sql`ORDER BY o.available_at,o.event_id LIMIT 32 FOR UPDATE OF o SKIP LOCKED`
    : Prisma.sql`ORDER BY x.available_at,x.id LIMIT 32 FOR UPDATE OF x SKIP LOCKED`;
  const key = change ? Prisma.sql`o.event_id` : Prisma.sql`x.id`;
  return db.$transaction(async tx => {
    const batch = await tx.$queryRaw<
      { source: string }[]
    >`WITH sources AS MATERIALIZED (${base} ${pick}),
      reserved AS (
        INSERT INTO extension_delivery_days(workspace_id,day,used)
        SELECT DISTINCT workspace_id,${day},0 FROM sources ORDER BY workspace_id
        ON CONFLICT(workspace_id,day) DO UPDATE SET used=extension_delivery_days.used
      )
      SELECT source FROM sources`;
    if (!batch.length) return 0;
    const ids = batch.map(item => item.source);
    return tx.$executeRaw`WITH RECURSIVE sources AS MATERIALIZED (
      ${base} AND ${key}=ANY(${ids}::uuid[])),
    candidates AS (${destinations}),
    recipients AS MATERIALIZED (
      SELECT DISTINCT ON (r.event_id,r.target_id,r.channel) r.* FROM candidates r
      WHERE NOT EXISTS (SELECT 1 FROM extension_record_deliveries d
        WHERE d.event_id=r.event_id AND d.target_id=r.target_id AND d.channel=r.channel)
      ORDER BY r.event_id,r.target_id,r.channel,r.source
    ),
    demand AS (
      SELECT workspace_id,source,count(*)::int AS needed,
        row_number() OVER (PARTITION BY workspace_id ORDER BY at,source) AS position
      FROM recipients GROUP BY workspace_id,source,at
    ),
    capacity AS (
      SELECT d.*,8192-c.used AS remaining
      FROM demand d JOIN extension_delivery_days c USING(workspace_id)
      WHERE d.position=1 AND c.day=${day}
      UNION ALL
      SELECT d.*,prev.remaining-CASE WHEN prev.needed<=prev.remaining THEN prev.needed ELSE 0 END
      FROM demand d JOIN capacity prev ON d.workspace_id=prev.workspace_id AND d.position=prev.position+1
    ),
    postponed_sources AS (SELECT source FROM capacity WHERE needed>remaining),
    queued AS (
      INSERT INTO extension_record_deliveries(id,event_id,workspace_id,extension_id,type_id,record_id,actor_id,owner_id,
        target_id,route_id,revision,effect_id,channel,created_at)
      SELECT gen_random_uuid(),event_id,workspace_id,extension_id,type_id,record_id,actor_id,owner_id,
        target_id,route_id,revision,effect_id,channel,at FROM recipients r
      WHERE NOT EXISTS(SELECT 1 FROM postponed_sources p WHERE p.source=r.source)
      ORDER BY event_id,target_id,channel ON CONFLICT(event_id,target_id,channel) DO NOTHING
      RETURNING workspace_id
    ),
    charged AS (
      UPDATE extension_delivery_days d SET used=d.used+q.amount
      FROM (SELECT workspace_id,count(*)::int AS amount FROM queued GROUP BY workspace_id) q
      WHERE d.workspace_id=q.workspace_id AND d.day=${day}
    ),
    ${change ? processChanges : processEffects}`;
  });
}
