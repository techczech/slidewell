import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { binToken } from './piles'

export type ReviewWell = { path: string; device: bigint; inode: bigint }

export function checkedReviewWell(root: string): ReviewWell | undefined {
  try {
    const path = realpathSync.native(root)
    const db = statSync(join(path, 'triage.db'), { bigint: true })
    if (db.isFile()) return { path, device: db.dev, inode: db.ino }
  } catch {
    return undefined
  }
  return undefined
}

export function sameReviewWell(first: ReviewWell | undefined, second: ReviewWell | undefined): boolean {
  return first !== undefined && second !== undefined &&
    first.path === second.path && first.device === second.device && first.inode === second.inode
}

export function reviewWellToken(
  well: ReviewWell | undefined,
  action: 'empty-bin' | 'blind-answers',
  items: string[]
): string | null {
  if (!well) return null
  const authority = JSON.stringify([action, well.path, String(well.device), String(well.inode)])
  return binToken([authority, ...items])
}
