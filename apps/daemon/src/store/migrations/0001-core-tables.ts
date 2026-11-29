import type { Migration } from './types'

export const migration0001: Migration = {
  version: 1,
  name: 'core tables',
  up(db) {
    db.exec(`
      CREATE TABLE events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            TEXT NOT NULL,
        source        TEXT NOT NULL,
        session_id    TEXT,
        hook_event    TEXT NOT NULL,
        tool_use_id   TEXT,
        payload_json  TEXT NOT NULL,
        dedupe_key    TEXT UNIQUE
      );
      CREATE INDEX events_session ON events(session_id, id);
      CREATE INDEX events_ts ON events(ts);

      CREATE TABLE projects (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        root_path   TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'active',
        tags_json   TEXT NOT NULL DEFAULT '[]',
        color       TEXT NOT NULL,
        hub_note    TEXT
      );

      CREATE TABLE sessions (
        id            TEXT PRIMARY KEY,
        project_id    TEXT NOT NULL REFERENCES projects(id),
        title         TEXT NOT NULL,
        source        TEXT NOT NULL,
        kind          TEXT NOT NULL,
        status        TEXT NOT NULL,
        model         TEXT NOT NULL,
        cwd           TEXT NOT NULL,
        branch        TEXT,
        started_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        current_tool  TEXT,
        cost_usd      REAL NOT NULL DEFAULT 0,
        context_pct   REAL NOT NULL DEFAULT 0,
        summary       TEXT,
        related_notes_json TEXT,
        error         TEXT
      );
      CREATE INDEX sessions_updated ON sessions(updated_at);

      CREATE TABLE agents (
        session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id            TEXT NOT NULL,
        ord           INTEGER NOT NULL,
        parent_id     TEXT,
        type          TEXT NOT NULL,
        status        TEXT NOT NULL,
        last_message  TEXT NOT NULL DEFAULT '',
        description   TEXT,
        current_tool  TEXT,
        PRIMARY KEY (session_id, id)
      );

      CREATE TABLE tasks (
        id              TEXT PRIMARY KEY,
        ord             INTEGER NOT NULL,
        project_id      TEXT,
        title           TEXT NOT NULL,
        description     TEXT,
        col             TEXT NOT NULL,
        priority        TEXT NOT NULL,
        session_ids_json TEXT NOT NULL DEFAULT '[]',
        source          TEXT NOT NULL,
        branch          TEXT,
        pr_url          TEXT,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE approvals (
        id            TEXT PRIMARY KEY,
        ord           INTEGER NOT NULL,
        kind          TEXT NOT NULL,
        title         TEXT NOT NULL,
        detail        TEXT NOT NULL,
        requested_at  TEXT NOT NULL,
        session_id    TEXT,
        status        TEXT NOT NULL,
        risk          TEXT NOT NULL,
        tier          TEXT NOT NULL,
        preview       TEXT,
        area          TEXT NOT NULL,
        ref_id        TEXT,
        origin        TEXT NOT NULL DEFAULT 'lane',
        decided_at    TEXT
      );
      CREATE INDEX approvals_status ON approvals(status);

      CREATE TABLE chat_messages (
        ord         INTEGER PRIMARY KEY AUTOINCREMENT,
        id          TEXT NOT NULL UNIQUE,
        role        TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        modality    TEXT NOT NULL,
        parts_json  TEXT NOT NULL
      );

      CREATE TABLE audit (
        ord           INTEGER PRIMARY KEY AUTOINCREMENT,
        id            TEXT NOT NULL UNIQUE,
        at            TEXT NOT NULL,
        actor         TEXT NOT NULL,
        action        TEXT NOT NULL,
        target        TEXT NOT NULL,
        outcome       TEXT NOT NULL,
        sent_to_cloud TEXT,
        detail        TEXT,
        sensitive     INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE kv (
        key         TEXT PRIMARY KEY,
        value_json  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
    `)
  },
}
