export class UserError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BotRulesError'
  }
}

export function fail(message: string): never {
  throw new UserError(message)
}

export function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function toUserError(error: unknown, fallback = '操作失败，请稍后重试'): UserError {
  if (error instanceof UserError) return error
  if (error instanceof Error && /[\u4e00-\u9fff]/u.test(error.message)) {
    return new UserError(error.message)
  }
  return new UserError(fallback)
}
