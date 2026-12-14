import uuid from '@/utils/uuid'
import setIntervalImmediate from '@/utils/setIntervalImmediate'
import extractTransfer from '@/utils/extractTransfer'
import {
  checkMessage,
  Message,
  MESSAGE_SENDER_TYPE,
  MESSAGE_TYPE,
  MessageMeta,
  MessageSenderType,
} from './protocol'
import type { Logger, LogLevel } from '@/utils/createLogger'

const PROXY_MARKER = Symbol('PROXY_MARKER')

type MaybePromise<T> = T | Promise<T>

export type OffMessage = () => MaybePromise<void>

export type SendMessage<T extends MessageMeta = MessageMeta> = (
  message: Message<T>,
  transfer: Transferable[],
) => MaybePromise<void>

export type OnMessage<T extends MessageMeta = MessageMeta> = (
  callback: (message?: Partial<Message<T>>) => void,
) => MaybePromise<OffMessage | void>

export interface Adapter<T extends MessageMeta = MessageMeta> {
  name?: string
  logger?: Logger
  sendMessage: SendMessage<T>
  onMessage: OnMessage<T>
}

type InternalAdapter = Omit<Adapter, 'logger' | 'onMessage'> & {
  onMessage: (
    callback: (message: Message) => void,
    match?: (message: Message) => boolean,
  ) => MaybePromise<OffMessage | void>
}

export type Context<T extends Record<string, any> = Record<string, any>> = (...args: any[]) => T

export interface Options {
  namespace?: string
  readinessCheck?: boolean
  readinessInterval?: number
  readinessTimeout?: number
  responseTimeout?: number
  transfer?: boolean
}

export const isProxy = (target: any) => {
  return (
    target !== null &&
    (typeof target === 'object' || typeof target === 'function') &&
    target[PROXY_MARKER] === true
  )
}

const readinessCheck = async (adapter: InternalAdapter, options: Required<Options>) => {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const offMessages = new Set<OffMessage>()

  const clearReadinessInterval = setIntervalImmediate(async () => {
    try {
      const messageId = uuid()
      const offMessage = await adapter.onMessage(
        () => resolve(),
        (message) => message.type === MESSAGE_TYPE.PONG && message.id === messageId,
      )

      if (offMessage) offMessages.add(offMessage)

      const pingMessage: Message = {
        type: MESSAGE_TYPE.PING,
        sender: { type: MESSAGE_SENDER_TYPE.INJECTOR, name: adapter.name },
        id: messageId,
        path: [],
        meta: {},
        namespace: options.namespace,
        timeStamp: Date.now(),
      }
      await adapter.sendMessage(pingMessage, [])
    } catch (error) {
      reject(error)
    }
  }, options.readinessInterval)

  const readinessTimer = setTimeout(
    () => reject(new Error(`Readiness timeout: no response within ${options.readinessTimeout}ms.`)),
    options.readinessTimeout,
  )

  await promise.finally(() => {
    clearReadinessInterval()
    clearTimeout(readinessTimer)
    offMessages.forEach((offMessage) => offMessage())
    offMessages.clear()
  })
}

const withCheckMessage = (adapter: Adapter): InternalAdapter => ({
  name: adapter.name,
  sendMessage: (message, transfer) => {
    return adapter.sendMessage(message, transfer)
  },
  onMessage: (callback) => {
    return adapter.onMessage((message) => {
      if (!checkMessage(message)) return
      return callback(message as Message)
    })
  },
})

const withExtractTransfer = (
  adapter: InternalAdapter,
  options: Required<Options>,
): InternalAdapter => {
  if (!options.transfer) return adapter
  return {
    ...adapter,
    sendMessage: (message) => adapter.sendMessage(message, extractTransfer(message)),
  }
}

const withCheckEvent = (
  adapter: InternalAdapter,
  options: Required<Options>,
  actor: MessageSenderType,
): InternalAdapter => ({
  ...adapter,
  onMessage: (callback, match) => {
    return adapter.onMessage((message) => {
      if (message.namespace !== options.namespace) return
      if (message.sender.type === actor) return
      if (match && !match(message)) return
      return callback(message)
    })
  },
})

const withLogger = (
  adapter: InternalAdapter,
  level: LogLevel,
  actor: MessageSenderType,
  logger?: Logger,
): InternalAdapter => {
  if (!logger) return adapter

  return {
    ...adapter,
    sendMessage:
      level === 'event'
        ? (message, transfer) => {
            logger({ level, method: 'sendMessage', message, actor })
            return adapter.sendMessage(message, transfer)
          }
        : adapter.sendMessage,
    onMessage: (callback, match) => {
      return adapter.onMessage((message) => {
        logger({ level, method: 'onMessage', message, actor })
        return callback(message)
      }, match)
    },
  }
}

const withReadinessCheck = (
  adapter: InternalAdapter,
  options: Required<Options>,
): InternalAdapter => {
  if (!options.readinessCheck) return adapter
  return {
    ...adapter,
    sendMessage: async (message, transfer) => {
      if (
        message.sender.type === MESSAGE_SENDER_TYPE.INJECTOR &&
        message.type === MESSAGE_TYPE.APPLY
      ) {
        await readinessCheck(adapter, options)
      }
      return adapter.sendMessage(message, transfer)
    },
  }
}

const composeAdapter = (adapter: Adapter, options: Required<Options>, actor: MessageSenderType) => {
  return withReadinessCheck(
    withLogger(
      withCheckEvent(
        withLogger(
          withExtractTransfer(withCheckMessage(adapter), options),
          'debug',
          actor,
          adapter.logger,
        ),
        options,
        actor,
      ),
      'event',
      actor,
      adapter.logger,
    ),
    options,
  )
}

const createProvide = <T extends Record<string, any>>(
  target: T,
  adapter: InternalAdapter,
  options: Required<Options>,
) => {
  adapter.onMessage(
    async (message) => {
      switch (message.type) {
        case MESSAGE_TYPE.PING: {
          const pongMessage: Message = {
            type: MESSAGE_TYPE.PONG,
            sender: { type: MESSAGE_SENDER_TYPE.PROVIDER, name: adapter.name },
            id: message.id,
            path: message.path,
            meta: message.meta,
            namespace: options.namespace,
            timeStamp: Date.now(),
          }
          adapter.sendMessage(pongMessage, [])
          break
        }
        case MESSAGE_TYPE.APPLY: {
          let data: any
          let error: string | undefined
          try {
            const mapArgs = message.args?.map((arg) => {
              if (message.callbackIds?.includes(arg)) {
                return (...args: any[]) => {
                  const callbackMessage: Message = {
                    type: MESSAGE_TYPE.CALLBACK,
                    sender: { type: MESSAGE_SENDER_TYPE.PROVIDER, name: adapter.name },
                    id: arg,
                    path: message.path,
                    meta: message.meta,
                    data: args,
                    namespace: options.namespace,
                    timeStamp: Date.now(),
                  }
                  adapter.sendMessage(callbackMessage, [])
                }
              } else {
                return arg
              }
            })
            data = await message.path.reduce(
              (that, key, index, path) =>
                index === path.length - 1 ? that[key](...(mapArgs ?? [])) : that[key],
              target,
            )
          } catch (err) {
            error = (err as Error).message
          }
          const responseMessage: Message = {
            type: MESSAGE_TYPE.APPLY,
            sender: { type: MESSAGE_SENDER_TYPE.PROVIDER, name: adapter.name },
            id: message.id,
            path: message.path,
            data,
            error,
            meta: message.meta,
            namespace: options.namespace,
            timeStamp: Date.now(),
          }
          adapter.sendMessage(responseMessage, [])
          break
        }
      }
    },
    (message) => message.type === MESSAGE_TYPE.PING || message.type === MESSAGE_TYPE.APPLY,
  )
  return target
}

const createInject = <T extends Record<string, any>>(
  source: T,
  adapter: InternalAdapter,
  options: Required<Options>,
) => {
  const createProxy = (target: T, path: string[]) => {
    const proxy = new Proxy<T>(target, {
      get(_target, key, receiver) {
        if (key === PROXY_MARKER) {
          return true
        }
        /**
         * Return built-in function properties directly to support the apply trap.
         *
         * Problem: When the apply trap is invoked, JavaScript engine needs to verify that
         * the target is callable by checking function properties (apply, call, bind, etc.).
         * If we create a new proxy for these properties, the apply trap will fail with:
         * "Function.prototype.apply was called on an object that is not a function"
         *
         * Solution: Directly return these built-in properties from the function target,
         * allowing the apply trap to work correctly for RPC method calls.
         *
         * This enables:
         * 1. Deep property access: counter.foo.bar.getValue()
         * 2. Bridge pattern: defineProxy(() => proxy)
         */
        if (
          typeof _target === 'function' &&
          (key === 'apply' ||
            key === 'call' ||
            key === 'bind' ||
            key === 'length' ||
            key === 'name')
        ) {
          return Reflect.get(_target, key, receiver)
        }
        // Create new proxy node for deep access
        return createProxy((() => {}) as unknown as T, [...path, key] as string[])
      },
      async apply(_target, _this, args) {
        const { promise, resolve, reject } = Promise.withResolvers<any>()
        // Attach a no-op branch so an early error response arriving before `await sendMessage`
        // settles does not emit an unhandled rejection; the rejection still propagates via `return promise.finally(...)`.
        promise.catch(() => {})
        let offMessage: OffMessage | void = undefined
        const messageId = uuid()

        try {
          const callbackIds: string[] = []
          const mapArgs = args.map((arg) => {
            if (typeof arg === 'function') {
              const callbackId = uuid()
              callbackIds.push(callbackId)
              adapter.onMessage(
                (message) => arg(...message.data),
                (message) => message.type === MESSAGE_TYPE.CALLBACK && message.id === callbackId,
              )
              return callbackId
            } else {
              return arg
            }
          })

          offMessage = await adapter.onMessage(
            (message) => {
              if (message.error) reject(new Error(message.error))
              else resolve(message.data)
            },
            (message) => message.type === MESSAGE_TYPE.APPLY && message.id === messageId,
          )

          const applyMessage: Message = {
            type: MESSAGE_TYPE.APPLY,
            sender: { type: MESSAGE_SENDER_TYPE.INJECTOR, name: adapter.name },
            id: messageId,
            path,
            args: mapArgs,
            meta: {},
            callbackIds,
            timeStamp: Date.now(),
            namespace: options.namespace,
          }
          await adapter.sendMessage(applyMessage, [])
        } catch (error) {
          reject(error)
        }

        const responseTimer =
          options.responseTimeout > 0
            ? setTimeout(
                () =>
                  reject(
                    new Error(`Response timeout: no response within ${options.responseTimeout}ms.`),
                  ),
                options.responseTimeout,
              )
            : undefined

        return promise.finally(() => {
          clearTimeout(responseTimer)
          offMessage?.()
        })
      },
    })

    return proxy
  }

  return createProxy(source, [])
}

const provideProxy = <T extends Context>(context: T, options: Required<Options>) => {
  return <M extends MessageMeta = MessageMeta>(adapter: Adapter<M>, ...args: Parameters<T>) =>
    createProvide(
      context(...args) as ReturnType<T>,
      composeAdapter(adapter as unknown as Adapter, options, MESSAGE_SENDER_TYPE.PROVIDER),
      options,
    )
}

const injectProxy = <T extends Context>(context: T, options: Required<Options>) => {
  // The injector never runs `context`; it only needs it to infer the service shape.
  return <M extends MessageMeta = MessageMeta>(adapter: Adapter<M>) =>
    createInject(
      {} as ReturnType<T>,
      composeAdapter(adapter as unknown as Adapter, options, MESSAGE_SENDER_TYPE.INJECTOR),
      options,
    )
}

/**
 * Creates a pair of proxies for the provider (provide) and injector (inject) to facilitate method calls and callbacks across communication layers.
 *
 * @param context - A factory function that returns the target object to be proxied:
 *   - For the provider: Returns an object containing the actual method implementations that handle remote calls from injectors.
 *   - For the injector: Returns an object used for TypeScript type inference (actual calls are made through RPC proxy).
 * @param options - Configuration options:
 *   - namespace: The communication namespace used to isolate messages between different proxy instances (default is '__comctx__').
 *   - readinessCheck: Enable provider readiness check (default: true).
 *   - readinessInterval: The frequency at which to request readiness checks in milliseconds (default: 300).
 *   - readinessTimeout: Max wait time for readiness response in milliseconds (default: 1000).
 *   - responseTimeout: Max wait time for a method response in milliseconds after sending the request; 0 disables timeout (default: 0).
 *   - transfer: Whether to use transferable objects for message transfer (default is false).
 * @returns Returns a tuple containing two elements:
 *   - [0] provideProxy: Accepts an adapter and creates a provider proxy.
 *   - [1] injectProxy: Accepts an adapter and creates an injector proxy.
 *
 * @example
 * const [provide, inject] = defineProxy(() => ({
 *   add: (a, b) => a + b
 * }), { namespace: 'math' })
 *
 * // Provider
 * provide(providerAdapter)
 *
 * // Injector
 * const math = inject(injectorAdapter)
 * await math.add(2, 3) // 5
 */
export const defineProxy = <T extends Context>(context: T, options?: Options) => {
  const mergedOptions: Required<Options> = {
    namespace: options?.namespace ?? '__comctx__',
    readinessCheck: options?.readinessCheck ?? true,
    readinessInterval: options?.readinessInterval ?? 300,
    readinessTimeout: options?.readinessTimeout ?? 1000,
    responseTimeout: options?.responseTimeout ?? 0,
    transfer: options?.transfer ?? false,
  }

  if (mergedOptions.readinessTimeout <= mergedOptions.readinessInterval) {
    throw new Error(
      `Invalid readiness config: timeout (${mergedOptions.readinessTimeout}ms) must exceed interval (${mergedOptions.readinessInterval}ms).`,
    )
  }

  if (!Number.isFinite(mergedOptions.responseTimeout) || mergedOptions.responseTimeout < 0) {
    throw new Error(
      `Invalid responseTimeout config: timeout (${mergedOptions.responseTimeout}ms) must be a non-negative finite number.`,
    )
  }

  return [provideProxy(context, mergedOptions), injectProxy(context, mergedOptions)] as const
}

export default defineProxy
