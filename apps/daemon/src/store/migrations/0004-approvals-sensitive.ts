import type { Migration } from './types'

export const migration0004: Migration = {
  version: 4,
  name: 'approvals: private preview flag',
  up(db) {
    // An approval card whose preview holds private text (what she wants to remember): blurred in Guest mode, and the preview is
    // dropped from storage once it is decided. Without a column the flag survived only in the live event, not in a snapshot.
    db.exec(`ALTER TABLE approvals ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0;`)
  },
}
