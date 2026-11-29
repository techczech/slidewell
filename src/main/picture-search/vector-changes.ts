// Keep enough history for a worker to catch up after a burst of edits. A larger gap reloads once.
const RETAINED_CHANGES = 2048

export const VECTOR_CHANGES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS vector_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    old_rowid INTEGER,
    new_rowid INTEGER,
    new_id TEXT
  );
  CREATE TRIGGER IF NOT EXISTS vector_changes_trim AFTER INSERT ON vector_changes BEGIN
    DELETE FROM vector_changes WHERE seq <= new.seq - ${RETAINED_CHANGES};
  END;
  CREATE TRIGGER IF NOT EXISTS vector_changes_insert AFTER INSERT ON vectors BEGIN
    INSERT INTO vector_changes (new_rowid, new_id) VALUES (new.rowid, new.id);
  END;
  CREATE TRIGGER IF NOT EXISTS vector_changes_update AFTER UPDATE ON vectors BEGIN
    INSERT INTO vector_changes (old_rowid, new_rowid, new_id) VALUES (old.rowid, new.rowid, new.id);
  END;
  CREATE TRIGGER IF NOT EXISTS vector_changes_delete AFTER DELETE ON vectors BEGIN
    INSERT INTO vector_changes (old_rowid) VALUES (old.rowid);
  END;
`
