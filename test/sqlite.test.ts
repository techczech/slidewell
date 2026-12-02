import { afterAll, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query, runScript } from '../src/main/sqlite'

// macOS's temp path may pass through /var, which sqlite3 -nofollow refuses.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sw-db-')))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

it('initialises a new SQLite database and reopens it for reads and writes', async () => {
  const db = join(scratch, 'new.db')
  expect(existsSync(db)).toBe(false)
  await runScript(db, 'CREATE TABLE items (name TEXT); INSERT INTO items VALUES (\'first\');')
  expect(await query(db, 'SELECT name FROM items')).toEqual([{ name: 'first' }])
  await runScript(db, 'INSERT INTO items VALUES (\'second\');')
  expect(await query(db, 'SELECT name FROM items ORDER BY rowid')).toEqual([{ name: 'first' }, { name: 'second' }])
})

it('uses an existing empty database and preserves its contents on later opens', async () => {
  const db = join(scratch, 'existing.db')
  writeFileSync(db, '')
  const inode = statSync(db).ino
  await runScript(db, 'CREATE TABLE items (name TEXT); INSERT INTO items VALUES (\'first\');')
  await runScript(db, 'INSERT INTO items VALUES (\'second\');')
  expect(statSync(db).ino).toBe(inode)
  expect(await query(db, 'SELECT name FROM items ORDER BY rowid')).toEqual([{ name: 'first' }, { name: 'second' }])
})

it('refuses a linked parent without creating a database or changing existing bytes', async () => {
  const target = join(scratch, 'linked-parent-target')
  mkdirSync(target)
  const alias = join(scratch, 'linked-parent')
  symlinkSync(target, alias, 'dir')
  const otherFile = join(target, 'kept.txt')
  writeFileSync(otherFile, 'original fixture bytes')

  await expect(runScript(join(alias, 'stray.db'), 'CREATE TABLE items (name TEXT);')).rejects.toThrow()

  expect(readdirSync(target)).toEqual(['kept.txt'])
  expect(readFileSync(otherFile, 'utf8')).toBe('original fixture bytes')
})

it('preserves a populated database when its parent or leaf is linked', async () => {
  const parent = join(scratch, 'populated-target')
  mkdirSync(parent)
  const db = join(parent, 'existing.db')
  await runScript(db, 'CREATE TABLE items (name TEXT); INSERT INTO items VALUES (\'original\');')
  const bytes = readFileSync(db)
  const { ino, mtimeMs } = statSync(db)
  const parentAlias = join(scratch, 'populated-parent-alias')
  const leafAlias = join(scratch, 'populated-leaf-alias.db')
  symlinkSync(parent, parentAlias, 'dir')
  symlinkSync(db, leafAlias)

  for (const alias of [join(parentAlias, 'existing.db'), leafAlias]) {
    await expect(runScript(alias, 'INSERT INTO items VALUES (\'unexpected\');')).rejects.toThrow()
    expect(readFileSync(db)).toEqual(bytes)
    expect(statSync(db)).toMatchObject({ ino, mtimeMs })
  }
  expect(await query(db, 'SELECT name FROM items')).toEqual([{ name: 'original' }])
})

it('refuses a dangling database symlink without creating its target', async () => {
  const missing = join(scratch, 'missing.db')
  const dangling = join(scratch, 'dangling.db')
  symlinkSync(missing, dangling)
  await expect(runScript(dangling, 'CREATE TABLE items (name TEXT);')).rejects.toThrow()
  expect(existsSync(missing)).toBe(false)
})

it('refuses a directory at the database path', async () => {
  const db = join(scratch, 'directory.db')
  mkdirSync(db)
  await expect(runScript(db, 'CREATE TABLE items (name TEXT);')).rejects.toThrow()
  expect(statSync(db).isDirectory()).toBe(true)
})
