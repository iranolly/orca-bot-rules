export interface Rule {
  id: string
  title: string
  body: string
}

export interface Bot {
  id: string
  name: string
  disabledReason?: string
}

export interface Warning {
  message: string
  blocking: boolean
}

export type RowStatus =
  | 'add'
  | 'replace'
  | 'same'
  | 'skip'
  | 'failed'
  | 'added'
  | 'replaced'
  | 'restored'

export interface Row {
  id: string
  name: string
  status: RowStatus
  reason?: string
}

export interface LoadResult {
  rules: Rule[]
  revision: string
  warnings: Warning[]
  canUndo: boolean
}

export type SaveResult = LoadResult

export interface ListBotsResult {
  bots: Bot[]
}

export interface PreviewResult {
  previewId: string
  expiresAt: number
  block: string
  warnings: Warning[]
  rows: Row[]
}

export interface ApplyResult {
  rows: Row[]
  canUndo: boolean
}

export interface UndoResult {
  rows: Row[]
  canUndo: boolean
}

export interface SaveInput {
  rules: Rule[]
  revision: string
}

export interface PreviewInput {
  revision: string
  ruleIds: string[]
  botIds: string[]
}

export interface ApplyInput {
  previewId: string
  acknowledged: boolean
}
