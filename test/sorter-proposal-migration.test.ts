import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { migrateProposalColumns, SorterStore } from '../src/main/sorter/store'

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

it('keeps a previously partially migrated Throwaway date when proposing the same result again', () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-proposal-date-'))
  const store = new SorterStore(root)
  const db = new DatabaseSync(join(root, 'triage.db'))
  const old = '2026-09-01T12:00:00.000Z'
  const recorded = '2026-09-02T12:00:00.000Z'
  const row = (hash: string, proposal: 'keep' | 'throwaway') => ({ hash, proposal, confidence: 0.75, pKeep: 0.2, reason: 'fixture', rule: null })
  try {
    store.writeProposals([row('legacy', 'throwaway'), row('already-migrated', 'throwaway'), row('changed', 'keep')], 'fixture', null)
    db.prepare("UPDATE sorter_proposals SET proposed_at = ?, throwaway_since = NULL WHERE hash IN ('legacy', 'changed')").run(old)
    db.prepare("UPDATE sorter_proposals SET proposed_at = ?, throwaway_since = ? WHERE hash = 'already-migrated'").run(old, recorded)

    store.writeProposals([row('legacy', 'throwaway'), row('already-migrated', 'throwaway'), row('changed', 'throwaway')], 'fixture', null)
    const clock = (hash: string) => db.prepare('SELECT proposed_at, throwaway_since FROM sorter_proposals WHERE hash = ?').get(hash)
    expect(clock('legacy')).toMatchObject({ throwaway_since: old })
    expect(clock('already-migrated')).toMatchObject({ throwaway_since: recorded })
    const firstThrowaway = clock('changed')!
    expect(firstThrowaway.throwaway_since).toBe(firstThrowaway.proposed_at)
  } finally {
    db.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
