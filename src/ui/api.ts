import type {
  ApplyInput,
  Bot,
  ListBotsResponse,
  PreviewInput,
  PreviewResponse,
  Row,
  RowStatus,
  Rule,
  SaveInput,
  Warning,
  WorkspaceState,
  WriteRowsResponse
} from './types'

export type PanelRequest = (
  name: string,
  input?: unknown,
  options?: { timeoutMs?: number }
) => Promise<unknown>

export type PanelApi = {
  loadWorkspace(): Promise<WorkspaceState>
  saveWorkspace(input: SaveInput): Promise<WorkspaceState>
  listLocalBots(): Promise<ListBotsResponse>
  requestPreview(input: PreviewInput): Promise<PreviewResponse>
  applyPreview(input: ApplyInput): Promise<WriteRowsResponse>
  undoLastWrite(): Promise<WriteRowsResponse>
}

const ROW_STATUSES: readonly RowStatus[] = [
  'add',
  'replace',
  'same',
  'skip',
  'failed',
  'added',
  'replaced',
  'restored'
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function badShape(): never {
  throw new Error('后台返回的数据格式不正确，请更新插件后重试。')
}

function isRowStatus(value: unknown): value is RowStatus {
  return typeof value === 'string' && (ROW_STATUSES as readonly string[]).includes(value)
}

function parseRules(value: unknown): Rule[] {
  if (!Array.isArray(value)) badShape()
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.title !== 'string' ||
      typeof item.body !== 'string'
    ) {
      badShape()
    }
    return { id: item.id, title: item.title, body: item.body }
  })
}

function parseWarnings(value: unknown): Warning[] {
  if (!Array.isArray(value)) badShape()
  return value.map((item) => {
    if (!isRecord(item) || typeof item.message !== 'string' || typeof item.blocking !== 'boolean') {
      badShape()
    }
    return { message: item.message, blocking: item.blocking }
  })
}

function parseRows(value: unknown): Row[] {
  if (!Array.isArray(value)) badShape()
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      !isRowStatus(item.status)
    ) {
      badShape()
    }
    if (item.reason !== undefined && typeof item.reason !== 'string') badShape()
    const row: Row = { id: item.id, name: item.name, status: item.status }
    if (typeof item.reason === 'string') row.reason = item.reason
    return row
  })
}

function parseBots(value: unknown): Bot[] {
  if (!Array.isArray(value)) badShape()
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string'
    ) {
      badShape()
    }
    if (item.disabledReason !== undefined && typeof item.disabledReason !== 'string') badShape()
    const bot: Bot = { id: item.id, name: item.name }
    if (typeof item.disabledReason === 'string') bot.disabledReason = item.disabledReason
    return bot
  })
}

function parseState(value: unknown): WorkspaceState {
  if (
    !isRecord(value) ||
    !Array.isArray(value.rules) ||
    typeof value.revision !== 'string' ||
    !Array.isArray(value.warnings) ||
    typeof value.canUndo !== 'boolean'
  ) {
    badShape()
  }
  return {
    rules: parseRules(value.rules),
    revision: value.revision,
    warnings: parseWarnings(value.warnings),
    canUndo: value.canUndo
  }
}

function parsePreview(value: unknown): PreviewResponse {
  if (
    !isRecord(value) ||
    typeof value.previewId !== 'string' ||
    typeof value.expiresAt !== 'number' ||
    !Number.isFinite(value.expiresAt) ||
    typeof value.block !== 'string' ||
    !Array.isArray(value.warnings) ||
    !Array.isArray(value.rows)
  ) {
    badShape()
  }
  return {
    previewId: value.previewId,
    expiresAt: value.expiresAt,
    block: value.block,
    warnings: parseWarnings(value.warnings),
    rows: parseRows(value.rows)
  }
}

function parseWriteRows(value: unknown): WriteRowsResponse {
  if (!isRecord(value) || !Array.isArray(value.rows) || typeof value.canUndo !== 'boolean') {
    badShape()
  }
  return { rows: parseRows(value.rows), canUndo: value.canUndo }
}

export function createPanelApi(request: PanelRequest): PanelApi {
  return {
    async loadWorkspace(): Promise<WorkspaceState> {
      return parseState(await request('load', {}))
    },
    async saveWorkspace(input: SaveInput): Promise<WorkspaceState> {
      return parseState(await request('save', input, { timeoutMs: 60000 }))
    },
    async listLocalBots(): Promise<ListBotsResponse> {
      const answer = await request('listBots', {})
      if (!isRecord(answer) || !Array.isArray(answer.bots)) badShape()
      return { bots: parseBots(answer.bots) }
    },
    async requestPreview(input: PreviewInput): Promise<PreviewResponse> {
      return parsePreview(await request('preview', input, { timeoutMs: 60000 }))
    },
    async applyPreview(input: ApplyInput): Promise<WriteRowsResponse> {
      return parseWriteRows(await request('apply', input, { timeoutMs: 120000 }))
    },
    async undoLastWrite(): Promise<WriteRowsResponse> {
      return parseWriteRows(await request('undo', {}, { timeoutMs: 120000 }))
    }
  }
}
