import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

/**
 * Ordered schema migrations. Never edit a shipped migration; append a new one.
 * The applied version is tracked with SQLite's `user_version` pragma.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE metrics (
    id                  TEXT PRIMARY KEY,
    key                 TEXT NOT NULL UNIQUE,
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    type                TEXT NOT NULL CHECK (type IN ('conversion', 'mean', 'ratio')),
    event_name          TEXT NOT NULL,
    value_source        TEXT NOT NULL DEFAULT 'count' CHECK (value_source IN ('count', 'value')),
    denominator_event   TEXT,
    denominator_source  TEXT NOT NULL DEFAULT 'count' CHECK (denominator_source IN ('count', 'value')),
    higher_is_better    INTEGER NOT NULL DEFAULT 1,
    window_hours        REAL,
    capping_type        TEXT NOT NULL DEFAULT 'none' CHECK (capping_type IN ('none', 'absolute', 'percentile')),
    capping_value       REAL NOT NULL DEFAULT 0,
    cuped               INTEGER NOT NULL DEFAULT 0,
    cuped_lookback_days INTEGER NOT NULL DEFAULT 14,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
  );

  CREATE TABLE experiments (
    id                  TEXT PRIMARY KEY,
    key                 TEXT NOT NULL UNIQUE,
    name                TEXT NOT NULL,
    hypothesis          TEXT NOT NULL DEFAULT '',
    description         TEXT NOT NULL DEFAULT '',
    owner               TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL CHECK (status IN ('draft', 'running', 'stopped', 'archived')),
    variants            TEXT NOT NULL,
    coverage            REAL NOT NULL DEFAULT 1,
    targeting           TEXT NOT NULL DEFAULT '[]',
    layer_key           TEXT,
    layer_start         REAL,
    layer_end           REAL,
    seed                TEXT NOT NULL,
    primary_metric_id   TEXT NOT NULL REFERENCES metrics(id),
    secondary_metric_ids TEXT NOT NULL DEFAULT '[]',
    guardrail_metric_ids TEXT NOT NULL DEFAULT '[]',
    stats               TEXT NOT NULL,
    planning            TEXT NOT NULL DEFAULT '{}',
    started_at          INTEGER,
    stopped_at          INTEGER,
    decision            TEXT,
    rollout_variant     TEXT,
    rejected_exposures  INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
  );
  CREATE INDEX experiments_status ON experiments(status);

  -- One row per (experiment, user): first exposure wins.
  CREATE TABLE exposures (
    experiment_id    TEXT NOT NULL,
    user_id          TEXT NOT NULL,
    variant          TEXT NOT NULL,
    first_exposed_at INTEGER NOT NULL,
    last_exposed_at  INTEGER NOT NULL,
    exposure_count   INTEGER NOT NULL DEFAULT 1,
    conflicting      INTEGER NOT NULL DEFAULT 0,
    dims             TEXT,
    PRIMARY KEY (experiment_id, user_id)
  ) WITHOUT ROWID;

  CREATE TABLE events (
    id          INTEGER PRIMARY KEY,
    user_id     TEXT NOT NULL,
    name        TEXT NOT NULL,
    value       REAL,
    ts          INTEGER NOT NULL,
    properties  TEXT,
    received_at INTEGER NOT NULL
  );
  CREATE INDEX events_user_name_ts ON events(user_id, name, ts);
  CREATE INDEX events_name_ts ON events(name, ts);
  CREATE INDEX events_ts ON events(ts);

  CREATE TABLE snapshots (
    id            INTEGER PRIMARY KEY,
    experiment_id TEXT NOT NULL,
    as_of         INTEGER NOT NULL,
    computed_at   INTEGER NOT NULL,
    results       TEXT NOT NULL
  );
  CREATE INDEX snapshots_experiment ON snapshots(experiment_id, as_of);

  CREATE TABLE audit_log (
    id            INTEGER PRIMARY KEY,
    experiment_id TEXT NOT NULL,
    action        TEXT NOT NULL,
    details       TEXT NOT NULL DEFAULT '{}',
    at            INTEGER NOT NULL
  );
  CREATE INDEX audit_experiment ON audit_log(experiment_id, at);
  `,
];

export function openDatabase(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  // Set the busy timeout first so concurrent first opens wait instead of failing.
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

/**
 * Apply pending migrations one at a time. Each step re-reads the version inside
 * an IMMEDIATE (write-locked) transaction, so two processes opening the same
 * database at once (e.g. the server and the demo seeder) cannot both apply it.
 */
export function migrate(db: DB): void {
  const step = db.transaction((): boolean => {
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version >= MIGRATIONS.length) return false;
    db.exec(MIGRATIONS[version]);
    db.pragma(`user_version = ${version + 1}`);
    return true;
  });
  while (step.immediate()) {
    /* keep applying until up to date */
  }
}
