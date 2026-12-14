import { Message, MESSAGE_SENDER_TYPE, MESSAGE_TYPE, MessageSenderType } from '@/protocol'

export type LogLevel = 'event' | 'debug'

export type LogMethod = 'sendMessage' | 'onMessage'

export interface LogRecord {
  level: LogLevel
  method: LogMethod
  message: Message
  actor: MessageSenderType
}

export type Logger = (record: LogRecord) => void

export interface LoggerOptions {
  level?: LogLevel
}

const colors = {
  event: '#0ea5e9',
  debug: '#0ea5e9',
  [MESSAGE_SENDER_TYPE.PROVIDER]: '#8b5cf6',
  [MESSAGE_SENDER_TYPE.INJECTOR]: '#0891b2',
  sendMessage: '#f97316',
  onMessage: '#22c55e',
  [MESSAGE_TYPE.APPLY]: '#2563eb',
  [MESSAGE_TYPE.CALLBACK]: '#a855f7',
  [MESSAGE_TYPE.PING]: '#eab308',
  [MESSAGE_TYPE.PONG]: '#14b8a6',
} as const

const style = (color: string, pill: boolean) =>
  pill
    ? `color: #fff; background: ${color}; border-radius: 3px; padding: 1px 4px;`
    : `color: ${color}`

/**
 * Creates a formatted console logger for Comctx.
 *
 * @param options - Optional logger configuration:
 *   - level: `'event'` (default, matched Comctx event traffic only) or `'debug'` (includes raw pre-filter incoming messages).
 * @returns A `Logger` function that can be assigned to an `Adapter`'s `logger` property.
 */
export const createLogger = (options?: LoggerOptions): Logger => {
  return ({ level, method, message, actor }) => {
    if (options?.level !== 'debug' && level === 'debug') return

    const pill = level === 'event'
    console.debug(
      `%ccomctx:${level}%c %c${actor}%c %c${method}%c %c${message.type}%c`,
      style(colors[level], pill),
      '',
      style(colors[actor], pill),
      '',
      style(colors[method], pill),
      '',
      `color: ${colors[message.type]}`,
      '',
      message,
    )
  }
}

export default createLogger
