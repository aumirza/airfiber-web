import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { HistoryEntry } from '@airfiber/protocol'

export type { HistoryEntry }

const path = process.env.CALL_HISTORY_PATH || 'data/call-history.json'
const history: HistoryEntry[] = []
try {
  const entries: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (Array.isArray(entries)) history.push(...(entries as HistoryEntry[]).slice(0, 100))
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Could not read call history', error)
}

export function recentCalls(): HistoryEntry[] {
  return history
}

export function recordCall(entry: HistoryEntry) {
  history.unshift(entry)
  history.length = Math.min(history.length, 100)
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path + '.tmp', JSON.stringify(history), { mode: 0o600 })
    renameSync(path + '.tmp', path)
  } catch (error) {
    console.error('Could not save call history', error)
  }
}
