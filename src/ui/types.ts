// Local panel-side contract types. The formal worker may declare its own protocol file later;
// the panel validates the JSON it receives so a missing or outdated worker never crashes the UI.

export type Rule = { id: string; title: string; body: string }

export type Bot = { id: string; name: string; disabledReason?: string }

export type Warning = { message: string; blocking: boolean }

export type RowStatus =
  | 'add'
  | 'replace'
  | 'same'
  | 'skip'
  | 'failed'
  | 'added'
  | 'replaced'
  | 'restored'

export type Row = { id: string; name: string; status: RowStatus; reason?: string }

export type WorkspaceState = {
  rules: Rule[]
  revision: string
  warnings: Warning[]
  canUndo: boolean
}

export type SaveInput = { rules: Rule[]; revision: string }

export type ListBotsResponse = { bots: Bot[] }

export type PreviewInput = { revision: string; ruleIds: string[]; botIds: string[] }

export type PreviewResponse = {
  previewId: string
  expiresAt: number
  block: string
  warnings: Warning[]
  rows: Row[]
}

export type ApplyInput = { previewId: string; acknowledged: boolean }

export type WriteRowsResponse = { rows: Row[]; canUndo: boolean }

export type Notice = {
  tone: 'success' | 'danger' | 'warning' | 'neutral'
  title?: string
  message: string
}

export type ResultKind = 'apply' | 'undo'

export type OperationResult = { kind: ResultKind; rows: Row[] }

export type RowContext = 'preview' | 'result'
