/**
 * Tiny wrapper around the system `sqlite3` binary — no native module (no electron-rebuild).
 * Reads are -json; writes execute a script. Params are inlined as hardened literals
 * (numbers verified finite; strings single-quote-escaped) so user input is data, never syntax.
 */
import { execFile } from 'node:child_process'
import { closeSync, constants, existsSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'

export function sqlite3Bin(): string {
  return existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3'
}

function literal(v: string | number | null): string {
  if (v === null) return 'NULL'
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`non-finite param: ${v}`)
    return String(v)
  }
  return `'${v.replace(/'/g, "''")}'`
}

function inline(sql: string, params: Array<string | number | null>): string {
  let i = 0
  const out = sql.replace(/\?/g, () => {
    if (i >= params.length) throw new Error('more ? than params')
    return literal(params[i++])
  })
  if (i !== params.length) throw new Error(`placeholder/param mismatch (${i} vs ${params.length})`)
  return out
}

function exec(args: string[], script: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(sqlite3Bin(), args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || '').toString().trim() || err.message)) : resolve((stdout || '').toString())
    )
    child.stdin?.end(script)
  })
}

/** Read query → rows as objects. Opens the DB read-only. */
export async function query<T = Record<string, string>>(
  dbPath: string,
  sql: string,
  params: Array<string | number | null> = [],
  timeoutMs = 8000
): Promise<T[]> {
  // `.timeout` is a CLI dot-command: it sets the busy timeout silently (a `PRAGMA busy_timeout`
  // would emit its own result row and corrupt the -json output with a second JSON array).
  const body = inline(sql, params)
  const script = `.timeout 4000\n${body.endsWith(';') ? body : `${body};`}`
  const out = await exec(['-json', '-readonly', `file:${dbPath}?mode=ro`], script, timeoutMs)
  const t = out.trim()
  if (!t) return []
  try {
    return JSON.parse(t) as T[]
  } catch {
    throw new Error(`sqlite3 non-JSON: ${t.slice(0, 160)}`)
  }
}

/** Write/DDL → executes against a writable DB (created if absent). */
export async function run(dbPath: string, sql: string, params: Array<string | number | null> = [], timeoutMs = 8000): Promise<void> {
  const body = inline(sql, params)
  const script = `.timeout 4000\n${body.endsWith(';') ? body : `${body};`}`
  await exec([dbPath], script, timeoutMs)
}

function ensureScriptDatabase(dbPath: string): void {
  const parent = dirname(dbPath)
  if (realpathSync(parent) !== parent) throw new Error(`SQLite database parent is not canonical: ${parent}`)
  // Some sqlite3 versions refuse to create a missing file with -nofollow.
  let fd: number
  try {
    fd = openSync(dbPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    if (!lstatSync(dbPath).isFile()) throw new Error(`SQLite database path is not a regular file: ${dbPath}`)
    return
  }
  closeSync(fd)
}

/**
 * Execute a complete script exactly as written: no `?` placeholder substitution, so `?` inside the
 * script's own string literals stays data. The caller quotes every value itself (see `sqlString`).
 * Opened with -bail (the first failing statement stops the script, so an open transaction is never
 * committed), -nofollow (a symlinked database file, dangling or not, is refused rather than opened or
 * created at its target) and -safe (no ATTACH, no file-writing or shell dot-commands).
 */
export async function runScript(dbPath: string, script: string, timeoutMs = 8000): Promise<void> {
  ensureScriptDatabase(dbPath)
  await exec(['-bail', '-nofollow', '-safe', dbPath], `.timeout 4000\n${script}\n`, timeoutMs)
}

/**
 * An SQL string literal for `runScript` scripts. NUL is removed (the CLI reads its input as C
 * strings, so a NUL would end the line mid-literal) and so is any lone UTF-16 surrogate (it cannot
 * be encoded as UTF-8 and would reach sqlite3 as a replacement byte sequence). Other control
 * characters, newlines included, are plain data inside a quoted literal.
 */
export function sqlString(s: string): string {
  const clean = s.replace(/\u0000/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
  return `'${clean.replace(/'/g, "''")}'`
}

/** Sanitise a user string for FTS5 MATCH (wrap bare tokens in quotes unless it uses FTS syntax). */
export function safeFtsQuery(raw: string): string {
  const q = raw.trim()
  if (!q) return q
  const lowered = ` ${q.toLowerCase()} `
  const hasSyntax = q.includes('"') || q.includes('*') || ['and', 'or', 'not'].some((op) => lowered.includes(` ${op} `)) || /^near\(/i.test(q)
  if (hasSyntax) return q
  return q
    .split(/\s+/)
    .map((t) => `"${t.replace(/"/g, '')}"`)
    .join(' ')
}
