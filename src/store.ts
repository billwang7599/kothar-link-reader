// Where reads are kept: <space>/link-reader/<read id>/. A read is written to a new folder beside it, which takes its place
// only once it's complete, so a failed read, or a crash part way, leaves the copy saved before.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

export type SavedRead = { file: string; readAt: string }

const FRESH = '.new-' // a read under way
const REPLACED = '.old-' // <read id>~<random>: the copy being replaced, for the moment between two renames
const RECORD = 'read.json'
const TEXT = 'read.md'

// Folders of reads under way. On globalThis, so a newer copy of this extension loaded into the same Kothar (an update)
// doesn't take a running read's folder for a leftover.
const KEY = Symbol.for('kothar.link-reader.reads')
const held = globalThis as { [KEY]?: Set<string> }
const underWay = (held[KEY] ??= new Set<string>())

const remove = (path: string) => rmSync(path, { recursive: true, force: true })

// Clears what a crash left: half-written reads go, and a copy that was being replaced comes back if nothing took its place.
function clearLeftovers(dir: string) {
  for (const name of readdirSync(dir)) {
    try {
      clearLeftover(dir, name)
    } catch {} // a file held open, say: the next read tries again
  }
}

function clearLeftover(dir: string, name: string) {
  const path = join(dir, name)
  if (name.startsWith(FRESH) && !underWay.has(path)) remove(path)
  if (!name.startsWith(REPLACED)) return
  const home = join(dir, name.slice(REPLACED.length).replace(/~[^~]*$/, ''))
  if (existsSync(home)) remove(path)
  else renameSync(path, home)
}

function putInPlace(fresh: string, home: string, dir: string) {
  const replaced = join(dir, `${REPLACED}${basename(home)}~${basename(fresh).slice(FRESH.length)}`)
  const had = existsSync(home)
  if (had) renameSync(home, replaced)
  try {
    renameSync(fresh, home)
  } catch (error) {
    if (had) renameSync(replaced, home)
    throw error
  }
  try {
    remove(replaced)
  } catch {} // the new copy is in place; clearLeftovers tries again
}

// Runs a read with a new folder to write in, then puts that folder at <dir>/<id>.
export async function keepRead<T>(dir: string, id: string, read: (fresh: string) => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true })
  clearLeftovers(dir)
  const fresh = mkdtempSync(join(dir, FRESH))
  underWay.add(fresh)
  try {
    const result = await read(fresh)
    putInPlace(fresh, join(dir, id), dir)
    return result
  } finally {
    remove(fresh)
    underWay.delete(fresh)
  }
}

// The copy of a read that's already saved, and when it was read.
export function savedRead(dir: string, id: string): SavedRead | undefined {
  const file = join(dir, id, TEXT)
  try {
    const { readAt } = JSON.parse(readFileSync(join(dir, id, RECORD), 'utf8')) as { readAt?: string }
    // Reads saved before readAt was: when the file was written.
    return existsSync(file) ? { file, readAt: readAt ?? statSync(file).mtime.toISOString() } : undefined
  } catch {
    return undefined
  }
}

const running = new Map<string, Promise<unknown>>()
const lastOf = new Map<string, Promise<unknown>>()

// A read already running for the same key is shared. Reads of one place with different keys go one after the other, so
// one never replaces the folder another is about to hand back.
export function shareRead<T>(place: string, key: string, read: () => Promise<T>): Promise<T> {
  const whole = `${place}\n${key}`
  const same = running.get(whole) as Promise<T> | undefined
  if (same) return same
  const before = lastOf.get(place)
  const job = before ? before.then(read, read) : read()
  running.set(whole, job)
  lastOf.set(place, job)
  const done = () => {
    running.delete(whole)
    if (lastOf.get(place) === job) lastOf.delete(place)
  }
  job.then(done, done)
  return job
}
