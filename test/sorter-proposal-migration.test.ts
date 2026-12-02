import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { migrateProposalColumns } from '../src/main/sorter/store'

it('applies the new proposal schema and the previous Throwaway dates together', () => {
  const db = new DatabaseSync(':memory:')
  const columns = () => db.prepare("SELECT name FROM pragma_table_info('sorter_proposals') ORDER BY cid").all()
  try {
    db.exec(`CREATE TABLE sorter_proposals (hash TEXT PRIMARY KEY, proposal TEXT NOT NULL, proposed_at TEXT NOT NULL);
      INSERT INTO sorter_proposals VALUES ('old', 'throwaway', '2026-09-01T12:00:00.000Z');
      INSERT INTO sorter_proposals VALUES ('keep', 'keep', '2026-09-03T12:00:00.000Z');
      CREATE TABLE migration_fixture (refuse INTEGER);
      INSERT INTO migration_fixture VALUES (1);
      CREATE TRIGGER refuse_date_backfill BEFORE UPDATE ON sorter_proposals
      WHEN (SELECT refuse FROM migration_fixture)
      BEGIN SELECT RAISE(ABORT, 'test refuses proposal-date backfill'); END`)
    const prior = columns()
    expect(() => migrateProposalColumns(db)).toThrow('test refuses proposal-date backfill')
    expect(columns()).toEqual(prior)
    expect(db.prepare('SELECT * FROM sorter_proposals ORDER BY hash').all()).toEqual([
      { hash: 'keep', proposal: 'keep', proposed_at: '2026-09-03T12:00:00.000Z' },
      { hash: 'old', proposal: 'throwaway', proposed_at: '2026-09-01T12:00:00.000Z' }
    ])
    db.exec('UPDATE migration_fixture SET refuse = 0')
    migrateProposalColumns(db)
    expect(db.prepare('SELECT hash, throwaway_since FROM sorter_proposals ORDER BY hash').all()).toEqual([
      { hash: 'keep', throwaway_since: null },
      { hash: 'old', throwaway_since: '2026-09-01T12:00:00.000Z' }
    ])
  } finally {
    db.close()
  }
})
