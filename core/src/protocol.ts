export const MESSAGE_TYPE = {
  APPLY: 'apply',
  CALLBACK: 'callback',
  PING: 'ping',
  PONG: 'pong',
} as const

export const MESSAGE_SENDER_TYPE = {
  PROVIDER: 'provider',
  INJECTOR: 'injector',
} as const

export type MessageType = (typeof MESSAGE_TYPE)[keyof typeof MESSAGE_TYPE]

export type MessageSenderType = (typeof MESSAGE_SENDER_TYPE)[keyof typeof MESSAGE_SENDER_TYPE]

export interface MessageSender {
  readonly type: MessageSenderType
  readonly name?: string
}

export type MessageMeta = object

export interface Message<T extends MessageMeta = MessageMeta> {
  readonly type: MessageType
  readonly id: string
  readonly path: string[]
  readonly sender: MessageSender
  readonly callbackIds?: string[]
  readonly args?: any[]
  readonly data?: any
  readonly error?: string
  readonly meta: T
  readonly namespace: string
  readonly timeStamp: number
}

const MESSAGE_TYPES = new Set<unknown>(Object.values(MESSAGE_TYPE))
const MESSAGE_SENDER_TYPES = new Set<unknown>(Object.values(MESSAGE_SENDER_TYPE))

export const checkMessage = (message?: Partial<Message>): message is Message =>
  !!message &&
  typeof message === 'object' &&
  MESSAGE_TYPES.has(message.type) &&
  !!message.id &&
  typeof message.id === 'string' &&
  Array.isArray(message.path) &&
  message.path.every((path) => typeof path === 'string') &&
  !!message.sender &&
  typeof message.sender === 'object' &&
  MESSAGE_SENDER_TYPES.has(message.sender.type) &&
  (message.sender.name === undefined || typeof message.sender.name === 'string') &&
  (message.callbackIds === undefined ||
    (Array.isArray(message.callbackIds) &&
      message.callbackIds.every((id) => typeof id === 'string'))) &&
  (message.args === undefined || Array.isArray(message.args)) &&
  (message.error === undefined || typeof message.error === 'string') &&
  !!message.meta &&
  typeof message.meta === 'object' &&
  !!message.namespace &&
  typeof message.namespace === 'string' &&
  !!message.timeStamp &&
  typeof message.timeStamp === 'number'
