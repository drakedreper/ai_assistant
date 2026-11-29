import type { Migration } from './types'

export const migration0002: Migration = {
  version: 2,
  name: 'agent events, usage, lane sessions',
  up(db) {
    db.exec(`
      CREATE TABLE agent_events (
        ord         INTEGER PRIMARY KEY AUTOINCREMENT,
        id          TEXT NOT NULL UNIQUE,
        ts          TEXT NOT NULL,
        session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id    TEXT,
        hook_event  TEXT NOT NULL,
        tool_name   TEXT,
        summary     TEXT NOT NULL,
        level       TEXT NOT NULL DEFAULT 'info'
      );
      CREATE INDEX agent_events_session ON agent_events(session_id, ord);

      CREATE TABLE usage (
        day       TEXT NOT NULL,
        lane      TEXT NOT NULL,
        model     TEXT NOT NULL,
        cost_usd  REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, lane, model)
      );

      CREATE TABLE lane_sessions (
        session_id  TEXT PRIMARY KEY,
        lane        TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
    `)
  },
}
