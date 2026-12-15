import uuid from '@/utils/uuid'
import type { Logger } from '@/utils/createLogger'
import { Message, MESSAGE_SENDER_TYPE, MESSAGE_TYPE, MessageMeta } from './protocol'
import { composeAdapter, withTimeout, type InternalAdapter, type MaybePromise } from './adapter'

const PROXY_MARKER = Symbol('PROXY_MARKER')
const FUNCTION_KEYS = new Set(['apply', 'call', 'bind', 'length', 'name'])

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
  [Symbol.dispose]?: () => void
  [Symbol.asyncDispose]?: () => PromiseLike<void>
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

type DisposableProxy<T, A> = T &
  (A extends AsyncDisposable
    ? A extends Disposable
      ? Disposable & AsyncDisposable
      : AsyncDisposable
    : Disposable)

export const isProxy = (target: any) => target?.[PROXY_MARKER] === true

const createProvide = <T extends Record<string, any>>(target: T, adapter: InternalAdapter) => {
  adapter.onMessage(
    async ({ type, id, path, meta, args, callbackIds }) => {
      if (type === MESSAGE_TYPE.PING)
        return adapter.sendMessage({ type: MESSAGE_TYPE.PONG, id, path, meta })

      const mappedArgs = args?.map((arg) =>
        callbackIds?.includes(arg)
          ? (...callbackArgs: any[]) =>
              adapter.sendMessage({
                type: MESSAGE_TYPE.CALLBACK,
                id: arg,
                path,
                meta,
                data: callbackArgs,
              })
          : arg,
      )
      const result = await Promise.resolve()
        .then(() =>
          path.reduce(
            (receiver, key, index) =>
              index === path.length - 1 ? receiver[key](...(mappedArgs ?? [])) : receiver[key],
            target,
          ),
        )
        .then(
          (data) => ({ data }),
          (error) => ({ error: error instanceof Error ? error.message : String(error) }),
        )
      return adapter.sendMessage({ type: MESSAGE_TYPE.APPLY, id, path, meta, ...result })
    },
    ({ type }) => type === MESSAGE_TYPE.PING || type === MESSAGE_TYPE.APPLY,
  )
  return target
}

const createInject = <T extends Record<string, any>>(
  adapter: InternalAdapter,
  responseTimeout: number,
) => {
  const createProxy = (target: any, path: string[]): any =>
    new Proxy(target, {
      get(currentTarget, key, receiver) {
        if (typeof key === 'symbol') {
          if (key === PROXY_MARKER) return true
          return path.length === 0 && (key === Symbol.dispose || key === Symbol.asyncDispose)
            ? Reflect.get(adapter, key)
            : undefined
        }
        if (key === 'then') return undefined
        // Preserve Function.prototype properties so the apply trap works on deep paths and bridges.
        if (typeof currentTarget === 'function' && FUNCTION_KEYS.has(key))
          return Reflect.get(currentTarget, key, receiver)
        return createProxy(() => {}, [...path, key])
      },
      async apply(_target, _thisArg, args) {
        const { promise, resolve, reject } = Promise.withResolvers<any>()
        // Guard against an early error response settling before `await adapter.sendMessage` completes.
        promise.catch(() => {})
        const messageId = uuid()
        const offApply = await adapter.onMessage(
          (message) =>
            message.error !== undefined ? reject(new Error(message.error)) : resolve(message.data),
          (message) => message.type === MESSAGE_TYPE.APPLY && message.id === messageId,
        )
        const offCallbacks: OffMessage[] = []

        try {
          const callbackIds: string[] = []
          const pendingCallbacks: Promise<unknown>[] = []
          const mappedArgs = args.map((arg) => {
            if (typeof arg !== 'function') return arg
            const callbackId = uuid()
            callbackIds.push(callbackId)
            const offMessage = adapter.onMessage(
              (message) => arg(...message.data),
              (message) => message.type === MESSAGE_TYPE.CALLBACK && message.id === callbackId,
            )
            if (typeof offMessage === 'function') offCallbacks.push(offMessage)
            else if (offMessage)
              pendingCallbacks.push(
                offMessage.then((resolved) => resolved && offCallbacks.push(resolved)),
              )
            return callbackId
          })
          if (pendingCallbacks.length) await Promise.all(pendingCallbacks)

          await adapter.sendMessage({
            type: MESSAGE_TYPE.APPLY,
            id: messageId,
            path,
            args: mappedArgs,
            callbackIds,
          })
        } catch (error) {
          offCallbacks.forEach((offMessage) => offMessage())
          reject(error)
        }

        return withTimeout(
          promise,
          responseTimeout,
          `Response timeout: no response within ${responseTimeout}ms.`,
        ).finally(() => offApply?.())
      },
    })

  return createProxy({}, []) as T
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

  return [
    <M extends MessageMeta = MessageMeta>(adapter: Adapter<M>, ...args: Parameters<T>) =>
      createProvide(
        context(...args) as ReturnType<T>,
        composeAdapter(adapter, mergedOptions, MESSAGE_SENDER_TYPE.PROVIDER),
      ),
    <A extends Adapter<any>>(adapter: A) =>
      createInject<ReturnType<T>>(
        composeAdapter(adapter, mergedOptions, MESSAGE_SENDER_TYPE.INJECTOR),
        mergedOptions.responseTimeout,
      ) as DisposableProxy<ReturnType<T>, A>,
  ] as const
}

export default defineProxy
