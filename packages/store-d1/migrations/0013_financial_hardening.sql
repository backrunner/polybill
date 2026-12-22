CREATE TABLE IF NOT EXISTS polybill_outbox_v2 (
  tenant_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'published', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, event_id, destination)
);

INSERT OR IGNORE INTO polybill_outbox_v2 (
  tenant_id,
  event_id,
  destination,
  payload,
  state,
  attempts,
  available_at
)
SELECT
  tenant_id,
  event_id,
  destination,
  payload,
  state,
  attempts,
  available_at
FROM polybill_outbox;

DROP TABLE polybill_outbox;

ALTER TABLE polybill_outbox_v2 RENAME TO polybill_outbox;

CREATE INDEX IF NOT EXISTS polybill_outbox_tenant_state
  ON polybill_outbox (tenant_id, state, available_at);

CREATE TABLE IF NOT EXISTS polybill_discount_redemptions_v2 (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('test', 'live')),
  redemption_id TEXT NOT NULL,
  discount_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  customer_ref TEXT,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'finalized', 'released')),
  redemption_count_before INTEGER NOT NULL,
  customer_redemption_count_before INTEGER NOT NULL,
  reserved_at TEXT NOT NULL,
  finalized_at TEXT,
  order_id TEXT,
  PRIMARY KEY (tenant_id, redemption_id),
  UNIQUE (tenant_id, connection_id, idempotency_key)
);

INSERT OR IGNORE INTO polybill_discount_redemptions_v2 (
  tenant_id,
  connection_id,
  environment,
  redemption_id,
  discount_id,
  idempotency_key,
  payload_hash,
  customer_ref,
  status,
  redemption_count_before,
  customer_redemption_count_before,
  reserved_at,
  finalized_at,
  order_id
)
SELECT
  r.tenant_id,
  r.connection_id,
  COALESCE(c.environment, 'test'),
  r.redemption_id,
  r.discount_id,
  r.idempotency_key,
  r.payload_hash,
  r.customer_ref,
  r.status,
  r.redemption_count_before,
  r.customer_redemption_count_before,
  r.reserved_at,
  r.finalized_at,
  r.order_id
FROM polybill_discount_redemptions r
LEFT JOIN polybill_connections c
  ON c.tenant_id = r.tenant_id AND c.connection_id = r.connection_id;

DROP TABLE polybill_discount_redemptions;

ALTER TABLE polybill_discount_redemptions_v2 RENAME TO polybill_discount_redemptions;

CREATE INDEX IF NOT EXISTS polybill_discount_redemptions_limit
  ON polybill_discount_redemptions (tenant_id, environment, discount_id, status);

CREATE INDEX IF NOT EXISTS polybill_discount_redemptions_customer_limit
  ON polybill_discount_redemptions (tenant_id, environment, discount_id, customer_ref, status);
