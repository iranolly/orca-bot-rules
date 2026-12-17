import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { UserError, errorCode } from './errors.ts'

const ROSTER_DOMAINS = ['bots', 'botsNewerAgents', 'botsUnreadable'] as const
const PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const FOLDER_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ALT_DATA_DIR_PATTERN = /^\.orca-[a-f0-9]{8}$/u
const LOCATION_ERROR = '无法确定当前 Orca 资料位置，请从 Orca 内重新打开插件后再试'

export interface LocalBotRosterEntry {
  id: string
  name: string
  folder: string
  hostId: 'local'
}

export type BotRosterSource = () => Promise<unknown>

export interface OrcaBotDataSourceResult {
  botsRoot: string
  roster: unknown
  scopeKey: string
}

export type OrcaBotDataSource = () => Promise<OrcaBotDataSourceResult>

export interface OrcaBotRosterOptions {
  userDataDir?: string
}

interface SqliteStatement {
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement
  close(): void
}

interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase
}

function rosterError(): never {
  throw new UserError('读取本机 bot 名单失败')
}

function locationError(): never {
  throw new UserError(LOCATION_ERROR)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireAbsolutePath(raw: string | undefined): string {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.trim() !== raw ||
    raw.includes('\0') ||
    !isAbsolute(raw)
  ) {
    locationError()
  }
  const resolved = resolve(raw)
  if (dirname(resolved) === resolved) locationError()
  return resolved
}

function resolveUserDataDir(options: OrcaBotRosterOptions): string {
  if (options.userDataDir !== undefined) {
    if (typeof options.userDataDir !== 'string' || options.userDataDir.length === 0) {
      rosterError()
    }
    return resolve(options.userDataDir)
  }
  const raw = process.env.ORCA_USER_DATA_PATH
  if (raw === undefined) locationError()
  return requireAbsolutePath(raw)
}

function resolveAppDataDir(home: string): string {
  const env = process.env
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support')
  if (process.platform === 'win32') return env.APPDATA || join(home, 'AppData', 'Roaming')
  return env.XDG_CONFIG_HOME || join(home, '.config')
}

function normalizedPath(value: string): string {
  return resolve(value).toLowerCase()
}

// Matches Orca 1.4.311 bot directory resolution: standard profile roots use
// ~/.orca/bots, while custom --user-data-dir locations use <userData>/bots.
export function resolveBotRootForUserData(userDataDir: string): string {
  try {
    const resolvedUserData = resolve(userDataDir)
    const home = homedir()
    const appData = resolveAppDataDir(home)
    const standardRoots = [
      join(appData, 'orca'),
      join(appData, 'orca-dev'),
      join(home, '.orca'),
    ]
    if (process.env.XDG_DATA_HOME) standardRoots.push(join(process.env.XDG_DATA_HOME, 'Orca'))
    const userDataIdentity = normalizedPath(resolvedUserData)
    const isStandard =
      standardRoots.some((item) => normalizedPath(item) === userDataIdentity) ||
      (normalizedPath(dirname(resolvedUserData)) === normalizedPath(home) &&
        ALT_DATA_DIR_PATTERN.test(basename(userDataIdentity)))
    const dataRoot = isStandard ? join(home, '.orca') : resolvedUserData
    return join(dataRoot, 'bots')
  } catch (error) {
    if (error instanceof UserError) throw error
    locationError()
  }
}

export function resolveOrcaBotsRoot(options: OrcaBotRosterOptions = {}): string {
  return resolveBotRootForUserData(resolveUserDataDir(options))
}

function pickRosterFields(state: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const domain of ROSTER_DOMAINS) {
    if (Object.prototype.hasOwnProperty.call(state, domain)) {
      fields[domain] = state[domain]
    }
  }
  return fields
}

async function readActiveProfileId(
  userDataDir: string,
): Promise<{ profileId: string | undefined; sawIndex: boolean }> {
  const indexPath = join(userDataDir, 'orca-profile-index.json')
  let sawIndex = false
  for (const candidate of [indexPath, `${indexPath}.bak`]) {
    let rawText: string
    try {
      const stat = await lstat(candidate)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        sawIndex = true
        continue
      }
      rawText = await readFile(candidate, 'utf8')
      sawIndex = true
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue
      sawIndex = true
      continue
    }
    try {
      const parsed: unknown = JSON.parse(rawText)
      if (!isRecord(parsed) || !Array.isArray(parsed.profiles)) continue
      const active = parsed.activeProfileId
      if (
        typeof active !== 'string' ||
        !PROFILE_ID_PATTERN.test(active) ||
        !parsed.profiles.some((item) => isRecord(item) && item.id === active)
      ) {
        continue
      }
      return { profileId: active, sawIndex: true }
    } catch {
      // Try the backup index next.
    }
  }
  return { profileId: undefined, sawIndex }
}

async function readLegacyState(filePath: string): Promise<Record<string, unknown>> {
  let rawText: string
  try {
    const stat = await lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) rosterError()
    rawText = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error instanceof UserError) throw error
    rosterError()
  }
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!isRecord(parsed)) rosterError()
    return pickRosterFields(parsed)
  } catch (error) {
    if (error instanceof UserError) throw error
    rosterError()
  }
}

async function readSqliteRoster(
  dbPath: string,
  profileId: string,
): Promise<Record<string, unknown>> {
  try {
    const stat = await lstat(dbPath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) rosterError()
  } catch (error) {
    if (error instanceof UserError) throw error
    rosterError()
  }

  let sqlite: SqliteModule
  try {
    sqlite = (await import('node:sqlite')) as unknown as SqliteModule
  } catch {
    rosterError()
  }

  let db: SqliteDatabase | undefined
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    const meta = db
      .prepare(`SELECT value FROM profile_state_meta WHERE key = 'profile_id'`)
      .get()
    if (!isRecord(meta) || meta.value !== profileId) rosterError()

    const rows = db
      .prepare(
        `SELECT domain, payload, content_hash FROM profile_state_documents
         WHERE domain IN (?, ?, ?)`,
      )
      .all(...ROSTER_DOMAINS)
    const fields: Record<string, unknown> = {}
    for (const row of rows) {
      if (!isRecord(row)) rosterError()
      const domain = row.domain
      const payload = row.payload
      const contentHash = row.content_hash
      if (
        typeof domain !== 'string' ||
        !(ROSTER_DOMAINS as readonly string[]).includes(domain) ||
        typeof payload !== 'string' ||
        typeof contentHash !== 'string'
      ) {
        rosterError()
      }
      const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
      if (digest !== contentHash) rosterError()
      try {
        fields[domain] = JSON.parse(payload)
      } catch {
        rosterError()
      }
    }
    return fields
  } catch (error) {
    if (error instanceof UserError) throw error
    rosterError()
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close failures for a read-only connection.
    }
  }
}

interface RosterSnapshot {
  roster: Record<string, unknown>
  profileId?: string
  mode: 'profile-db' | 'profile-legacy' | 'legacy-root'
}

async function loadRosterSnapshot(userDataDir: string): Promise<RosterSnapshot> {
  try {
    const { profileId, sawIndex } = await readActiveProfileId(userDataDir)
    if (profileId === undefined) {
      if (sawIndex) rosterError()
      const roster = await readLegacyState(join(userDataDir, 'orca-data.json'))
      return { roster, mode: 'legacy-root' }
    }

    const profileDir = join(userDataDir, 'profiles', profileId)
    const dbPath = join(profileDir, 'profile-state.db')
    let databaseExists = false
    try {
      const stat = await lstat(dbPath)
      databaseExists = true
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) rosterError()
    } catch (error) {
      if (error instanceof UserError) throw error
      if (errorCode(error) !== 'ENOENT') rosterError()
    }
    if (databaseExists) {
      const roster = await readSqliteRoster(dbPath, profileId)
      return { roster, profileId, mode: 'profile-db' }
    }
    const roster = await readLegacyState(join(profileDir, 'orca-data.json'))
    return { roster, profileId, mode: 'profile-legacy' }
  } catch (error) {
    if (error instanceof UserError) throw error
    rosterError()
  }
}

function scopeKeyFor(
  userDataDir: string,
  botsRoot: string,
  snapshot: RosterSnapshot,
): string {
  return [
    normalizedPath(userDataDir),
    normalizedPath(botsRoot),
    snapshot.mode,
    snapshot.profileId ?? '',
  ].join('\0')
}

export function createOrcaBotRoster(options: OrcaBotRosterOptions = {}): BotRosterSource {
  return async () => {
    try {
      const userDataDir = resolveUserDataDir(options)
      return (await loadRosterSnapshot(userDataDir)).roster
    } catch (error) {
      if (error instanceof UserError) throw error
      rosterError()
    }
  }
}

export function createOrcaBotDataSource(
  options: OrcaBotRosterOptions = {},
): OrcaBotDataSource {
  return async () => {
    try {
      const userDataDir = resolveUserDataDir(options)
      const botsRoot = resolveBotRootForUserData(userDataDir)
      const snapshot = await loadRosterSnapshot(userDataDir)
      return {
        botsRoot,
        roster: snapshot.roster,
        scopeKey: scopeKeyFor(userDataDir, botsRoot, snapshot),
      }
    } catch (error) {
      if (error instanceof UserError) throw error
      rosterError()
    }
  }
}

export function parseLocalBotRoster(raw: unknown): LocalBotRosterEntry[] {
  const source = Array.isArray(raw) ? { bots: raw } : raw
  if (!isRecord(source)) rosterError()

  const botsField = source.bots
  const newerField = source.botsNewerAgents
  if (botsField !== undefined && !Array.isArray(botsField)) rosterError()
  if (newerField !== undefined && !Array.isArray(newerField)) rosterError()

  const unreadable = source.botsUnreadable
  if (unreadable !== undefined) {
    if (!Array.isArray(unreadable)) rosterError()
    if (unreadable.length > 0) rosterError()
  }

  const records = [...(botsField ?? []), ...(newerField ?? [])]
  const entries: LocalBotRosterEntry[] = []
  const seenIds = new Set<string>()
  const seenFolders = new Set<string>()
  for (const item of records) {
    if (!isRecord(item)) rosterError()
    const hostId = item.hostId
    if (typeof hostId !== 'string' || hostId.length === 0) rosterError()
    if (hostId !== 'local') continue

    const id = item.id
    const name = item.name
    const folder = item.folder
    if (typeof id !== 'string' || id.trim().length === 0) rosterError()
    if (typeof name !== 'string' || name.trim().length === 0) rosterError()
    if (typeof folder !== 'string' || !FOLDER_PATTERN.test(folder)) rosterError()
    if (seenIds.has(id) || seenFolders.has(folder)) rosterError()
    seenIds.add(id)
    seenFolders.add(folder)
    entries.push({ id, name, folder, hostId: 'local' })
  }
  return entries
}
