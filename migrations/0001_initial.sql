PRAGMA foreign_keys = ON;

CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE warehouses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  time_zone TEXT NOT NULL
);

CREATE TABLE members (id TEXT PRIMARY KEY, display_name TEXT NOT NULL);

CREATE TABLE warehouse_memberships (
  member_id TEXT NOT NULL REFERENCES members(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  role TEXT NOT NULL CHECK (role IN ('picker', 'packer', 'warehouse_manager')),
  revoked_at TEXT,
  PRIMARY KEY (member_id, warehouse_id, role)
);

CREATE TABLE work_orders (
  id TEXT PRIMARY KEY,
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  business_id TEXT NOT NULL,
  source_order_ref TEXT NOT NULL,
  order_number TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted','allocated','picking','picked','packed','shipped','returned')),
  priority TEXT NOT NULL, channel TEXT NOT NULL, zone TEXT NOT NULL,
  promised_at TEXT NOT NULL, created_at TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  UNIQUE (business_id, warehouse_id, source_order_ref)
);
CREATE INDEX work_orders_queue ON work_orders (warehouse_id, status, promised_at);

CREATE TABLE work_lines (
  order_id TEXT NOT NULL REFERENCES work_orders(id),
  sku TEXT NOT NULL, name TEXT NOT NULL, location TEXT NOT NULL,
  ordered_quantity INTEGER NOT NULL CHECK (ordered_quantity > 0),
  picked_quantity INTEGER NOT NULL CHECK (picked_quantity BETWEEN 0 AND ordered_quantity),
  PRIMARY KEY (order_id, sku)
);

CREATE TABLE allocations (order_id TEXT PRIMARY KEY REFERENCES work_orders(id), reference TEXT NOT NULL, allocated_at TEXT NOT NULL);
CREATE TABLE packages (id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES work_orders(id), packed_at TEXT NOT NULL);
CREATE INDEX packages_packed_at ON packages (packed_at);
CREATE TABLE shipments (order_id TEXT PRIMARY KEY REFERENCES work_orders(id), carrier TEXT NOT NULL, tracking_number TEXT NOT NULL, shipped_at TEXT NOT NULL);
CREATE TABLE returns (order_id TEXT PRIMARY KEY REFERENCES work_orders(id), reason TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE work_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES work_orders(id),
  event TEXT NOT NULL, label TEXT NOT NULL,
  actor_member_id TEXT REFERENCES members(id), actor_role TEXT NOT NULL,
  request_id TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TRIGGER work_events_no_update BEFORE UPDATE ON work_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER work_events_no_delete BEFORE DELETE ON work_events BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE replay_results (
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (warehouse_id, member_id, idempotency_key)
);
