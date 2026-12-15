import type { Adapter, OffMessage, Options, SendMessage } from './comctx'
import {
  checkMessage,
  type Message,
  MESSAGE_SENDER_TYPE,
  MESSAGE_TYPE,
  type MessageMeta,
  type MessageSenderType,
} from './protocol'
import compose from '@/utils/compose'
import type { LogLevel, LogMethod } from '@/utils/createLogger'
import extractTransfer from '@/utils/extractTransfer'
import setIntervalImmediate from '@/utils/setIntervalImmediate'
import uuid from '@/utils/uuid'

export type MaybePromise<T> = T | Promise<T>
type OnMessageCallback = (message: Message) => void

export type MessagePayload = Omit<Message, 'sender' | 'namespace' | 'timeStamp' | 'meta'> & {
  meta?: MessageMeta
}

export interface InternalAdapter {
  sendMessage: (payload: MessagePayload) => MaybePromise<void>
  onMessage: (
    callback: OnMessageCallback,
    match: (message: Message) => boolean,
  ) => MaybePromise<OffMessage | void>
  [Symbol.dispose]?: () => void
  [Symbol.asyncDispose]?: () => PromiseLike<void>
}

export const withTimeout = <T>(promise: Promise<T>, timeout: number, message: string) => {
  if (timeout <= 0) return promise
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout)
    }),
  ]).finally(() => clearTimeout(timer))
}

const filter =
  (predicate: (message: Message) => boolean) =>
  (next: OnMessageCallback): OnMessageCallback =>
  (message) =>
    predicate(message) && next(message)

const tapMessage =
  (effect: (message: Message) => void) =>
  <Args extends [Message, ...any[]], Result>(next: (...args: Args) => Result) =>
  (...args: Args): Result => {
    effect(args[0])
    return next(...args)
  }

export const composeAdapter = (
  adapter: Adapter<any>,
  options: Required<Options>,
  actor: MessageSenderType,
): InternalAdapter => {
  const isInjector = actor === MESSAGE_SENDER_TYPE.INJECTOR
  const syncDispose =
    isInjector && Symbol.dispose ? adapter[Symbol.dispose]?.bind(adapter) : undefined
  const asyncDispose =
    isInjector && Symbol.asyncDispose ? adapter[Symbol.asyncDispose]?.bind(adapter) : undefined
  const disposers = isInjector ? new Set<OffMessage>() : undefined

  const addDisposer = (offMessage?: OffMessage | void): OffMessage | void => {
    if (!disposers || !offMessage) return offMessage
    const dispose: OffMessage = () => (disposers.delete(dispose) ? offMessage() : undefined)
    disposers.add(dispose)
    return dispose
  }

  const createMessage = (payload: MessagePayload): Message => ({
    meta: {},
    ...payload,
    sender: { type: actor, name: adapter.name },
    namespace: options.namespace,
    timeStamp: Date.now(),
  })

  const log = (level: LogLevel, method: LogMethod) =>
    adapter.logger
      ? [tapMessage((message) => adapter.logger!({ level, method, message, actor }))]
      : []

  const onMessage: InternalAdapter['onMessage'] = (callback, match) => {
    const handleMessage = compose<OnMessageCallback>(
      ...log('debug', 'onMessage'),
      filter(
        (message) =>
          message.namespace === options.namespace &&
          message.sender.type !== actor &&
          match(message),
      ),
      ...log('event', 'onMessage'),
    )(callback)

    const offMessage = adapter.onMessage(
      (message) => checkMessage(message) && handleMessage(message),
    )
    if (!disposers || !offMessage) return offMessage
    return typeof offMessage === 'function' ? addDisposer(offMessage) : offMessage.then(addDisposer)
  }

  const readinessCheck = async (sendPing: SendMessage) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const pingIds = new Set<string>()
    const offPong = await onMessage(
      () => resolve(),
      ({ type, id }) => type === MESSAGE_TYPE.PONG && pingIds.has(id),
    )
    const clearReadinessInterval = setIntervalImmediate(async () => {
      try {
        const id = uuid()
        pingIds.add(id)
        await sendPing(createMessage({ type: MESSAGE_TYPE.PING, id, path: [] }), [])
      } catch (error) {
        reject(error)
      }
    }, options.readinessInterval)

    return withTimeout(
      promise,
      options.readinessTimeout,
      `Readiness timeout: no response within ${options.readinessTimeout}ms.`,
    ).finally(() => {
      clearReadinessInterval()
      return offPong?.()
    })
  }

  const sendMessage = compose<SendMessage>(
    ...(isInjector && options.readinessCheck
      ? [
          (next: SendMessage): SendMessage =>
            async (message, transfer) => {
              if (message.type === MESSAGE_TYPE.APPLY) await readinessCheck(next)
              return next(message, transfer)
            },
        ]
      : []),
    ...log('event', 'sendMessage'),
    ...(options.transfer
      ? [
          (next: SendMessage): SendMessage =>
            (message) =>
              next(message, extractTransfer(message)),
        ]
      : []),
  )((message, transfer) => adapter.sendMessage(message, transfer))

  return {
    sendMessage: (payload) => sendMessage(createMessage(payload), []),
    onMessage,
    ...(isInjector &&
      Symbol.dispose &&
      (syncDispose || !asyncDispose) && {
        [Symbol.dispose]() {
          try {
            disposers!.forEach((dispose) => dispose())
          } finally {
            syncDispose?.()
          }
        },
      }),
    ...(asyncDispose && {
      async [Symbol.asyncDispose]() {
        try {
          await Promise.all([...disposers!].map((dispose) => dispose()))
        } finally {
          await asyncDispose()
        }
      },
    }),
  }
}
