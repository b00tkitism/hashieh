-- A route is always for one approved version of a workspace integration.
-- The personal inbox opt-in and the administrative service destination
-- have separate owners, permissions and immutable revisions.
BEGIN;
CREATE TABLE extension_record_routes (
  id UUID PRIMARY KEY,
  revision UUID NOT NULL UNIQUE,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  owner_id VARCHAR NOT NULL,
  scope_info JSONB NOT NULL,
  kind VARCHAR(12) NOT NULL CHECK (kind IN ('follow','send')),
  state VARCHAR(12) NOT NULL CHECK (state IN ('active','muted')),
  record_id UUID,
  connection_id UUID,
  connection_revision UUID,
  channels TEXT[] NOT NULL,
  actions TEXT[] NOT NULL,
  fields TEXT[] NOT NULL,
  after_event BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(workspace_id,extension_id,type_id)
    REFERENCES extension_record_types(workspace_id,extension_id,type_id) ON DELETE CASCADE,
  CHECK ((kind='follow' AND connection_id IS NULL AND connection_revision IS NULL
          AND 'inbox'=ANY(channels) AND cardinality(fields)=0) OR
         (kind='send' AND connection_id IS NOT NULL AND connection_revision IS NOT NULL
          AND cardinality(channels)=0 AND cardinality(fields)>0 AND record_id IS NULL))
);
CREATE UNIQUE INDEX extension_follows_owner ON extension_record_routes(workspace_id,extension_id,type_id,owner_id)
 WHERE kind='follow';
CREATE UNIQUE INDEX extension_routes_destination ON extension_record_routes(connection_id) WHERE kind='send';
CREATE INDEX extension_routes_owner ON extension_record_routes(owner_id,id);
CREATE INDEX extension_routes_scope ON extension_record_routes(workspace_id,extension_id,type_id,kind,id);
CREATE TABLE extension_route_audit (
  revision UUID PRIMARY KEY,
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  route_id UUID NOT NULL,
  owner_id VARCHAR NOT NULL,
  action VARCHAR(16) NOT NULL,
  connection_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX extension_routes_audit_expiry ON extension_route_audit(occurred_at);
CREATE INDEX extension_routes_audit_scope ON extension_route_audit(workspace_id,extension_id,occurred_at);

-- event_id is either a committed record change or a standalone job effect.
-- A scheduled create and its explicit notification share one event ID.
-- Store no record contents or addresses in the queue, tickets or receipts.
CREATE TABLE extension_record_deliveries (
  id UUID PRIMARY KEY,
  event_id UUID NOT NULL,
  workspace_id VARCHAR NOT NULL,
  extension_id VARCHAR(160) NOT NULL,
  type_id VARCHAR(48) NOT NULL,
  record_id UUID NOT NULL,
  actor_id VARCHAR NOT NULL,
  target_id VARCHAR NOT NULL,
  owner_id VARCHAR NOT NULL,
  route_id UUID,
  revision UUID,
  effect_id UUID,
  channel VARCHAR(12) NOT NULL CHECK(channel IN ('inbox','request','email','desktop','mobile')),
  state VARCHAR(12) NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','running','sent','queued','failed','revoked','skipped','expired')),
  reason VARCHAR(32),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_id UUID,
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ended_at TIMESTAMPTZ,
  FOREIGN KEY(workspace_id,extension_id,type_id)
    REFERENCES extension_record_types(workspace_id,extension_id,type_id) ON DELETE CASCADE,
  CHECK (route_id IS NOT NULL OR effect_id IS NOT NULL),
  UNIQUE (event_id,target_id,channel)
);
CREATE INDEX extension_deliveries_ready ON extension_record_deliveries(available_at,id)
 WHERE state IN ('pending','running') AND channel IN ('inbox','request','email');
CREATE INDEX extension_deliveries_alerts ON extension_record_deliveries(target_id,channel,created_at)
 WHERE state='pending' AND channel IN ('desktop','mobile');
CREATE INDEX extension_deliveries_owner ON extension_record_deliveries(workspace_id,extension_id,type_id,owner_id,id);
CREATE INDEX extension_deliveries_retire ON extension_record_deliveries(created_at);
CREATE INDEX extension_deliveries_route ON extension_record_deliveries(route_id,revision);
CREATE INDEX extension_deliveries_effect ON extension_record_deliveries(effect_id) WHERE effect_id IS NOT NULL;
CREATE TABLE extension_delivery_attempts (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id UUID NOT NULL REFERENCES extension_record_deliveries(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  state VARCHAR(12) NOT NULL,
  reason VARCHAR(32),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX extension_delivery_history ON extension_delivery_attempts(delivery_id,seq);
CREATE TABLE extension_delivery_days (
  workspace_id VARCHAR NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY(workspace_id,day)
);
CREATE INDEX extension_delivery_retire_days ON extension_delivery_days(day);

-- The delivery ID is also the opaque native inbox ticket. Routing changes
-- retire all approvals from the previous revision, including queued mail.
CREATE TABLE extension_record_notices (
  id UUID PRIMARY KEY REFERENCES extension_record_deliveries(id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  route_id UUID NOT NULL REFERENCES extension_record_routes(id) ON DELETE CASCADE,
  revision UUID NOT NULL,
  recipient_id VARCHAR NOT NULL,
  actor_id VARCHAR NOT NULL,
  record_id UUID NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  read_at TIMESTAMPTZ,
  UNIQUE(event_id,recipient_id)
);
CREATE INDEX extension_notices_account ON extension_record_notices(recipient_id,issued_at DESC,id);
CREATE INDEX extension_notices_route ON extension_record_notices(route_id,revision,issued_at DESC,id);
CREATE INDEX extension_notices_unread ON extension_record_notices(route_id,revision,record_id) WHERE read_at IS NULL;
CREATE INDEX extension_notices_retire ON extension_record_notices(issued_at);
ALTER TABLE extension_job_effects ADD COLUMN queued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
CREATE INDEX extension_delivery_change ON extension_record_events(operation_id,record_id);
COMMIT;
