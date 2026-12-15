import { test, describe, expect, vi } from 'vitest'
import { createLogger, defineProxy, MESSAGE_SENDER_TYPE, MESSAGE_TYPE } from 'comctx'
import type { Adapter, LogRecord, Logger, Message } from 'comctx'
import EventHub from '@resreq/event-hub'

class Counter {
  value: number

  constructor(value: number) {
    this.value = value
  }

  getValue() {
    return this?.value
  }

  async add(a: number, b: number) {
    this.value += a + b
    return this.value
  }
}

interface AdapterPairOptions {
  eventHub?: EventHub
  providerName?: string
  injectorName?: string
  providerLogger?: Logger
  injectorLogger?: Logger
  onInjectorOff?: () => void
  onSend?: (message: Message, transfer: Transferable[]) => void
}

const createAdapters = (options: AdapterPairOptions = {}) => {
  const eventHub = options.eventHub ?? new EventHub()
  const providerAdapter: Adapter = {
    name: options.providerName,
    logger: options.providerLogger,
    sendMessage: (message) => eventHub.emit('provider-to-injector', message),
    onMessage: (callback) => {
      eventHub.on('injector-to-provider', callback)
      return () => eventHub.off('injector-to-provider', callback)
    },
  }
  const injectorAdapter: Adapter = {
    name: options.injectorName,
    logger: options.injectorLogger,
    sendMessage: (message, transfer) => {
      options.onSend?.(message, transfer)
      eventHub.emit('injector-to-provider', message)
    },
    onMessage: (callback) => {
      eventHub.on('provider-to-injector', callback)
      return () => {
        options.onInjectorOff?.()
        eventHub.off('provider-to-injector', callback)
      }
    },
  }
  return { eventHub, providerAdapter, injectorAdapter }
}

describe('defineProxy', () => {
  test('should communicate between provider and injector without caching targets or proxies', async () => {
    const { providerAdapter, injectorAdapter } = createAdapters()
    const context = vi.fn((base = 0) => ({
      getValue: async () => 42 + base,
      add: async (a: number, b: number) => a + b + base,
    }))
    const [provide, inject] = defineProxy(context, { readinessCheck: false })

    const target1 = provide(providerAdapter, 0)
    const target2 = provide({ sendMessage: vi.fn(), onMessage: vi.fn() }, 10)
    const proxy1 = inject(injectorAdapter)
    const proxy2 = inject(injectorAdapter)

    expect(context).toHaveBeenCalledTimes(2)
    expect(target1).not.toBe(target2)
    expect(proxy1).not.toBe(proxy2)
    expect(await proxy1.getValue()).toBe(42)
    expect(await proxy1.add(10, 20)).toBe(30)
  })

  test('should isolate traffic across namespaces on a shared channel', async () => {
    const sharedHub = new EventHub()
    const first = createAdapters({ eventHub: sharedHub })
    const second = createAdapters({ eventHub: sharedHub })

    const [provideA, injectA] = defineProxy(() => ({ label: () => 'A' }), {
      namespace: 'ns-a',
      readinessCheck: false,
    })
    const [provideB, injectB] = defineProxy(() => ({ label: () => 'B' }), {
      namespace: 'ns-b',
      readinessCheck: false,
    })

    provideA(first.providerAdapter)
    provideB(second.providerAdapter)

    expect(await injectA(first.injectorAdapter).label()).toBe('A')
    expect(await injectB(second.injectorAdapter).label()).toBe('B')
  })

  test('should extract nested transferables with circular reference protection when transfer is enabled', async () => {
    const transfers: Transferable[][] = []
    const { providerAdapter, injectorAdapter } = createAdapters({
      onSend: (_message, transfer) => transfers.push(transfer),
    })

    const [provideTransfer, injectTransfer] = defineProxy(
      () => ({
        upload: (payload: {
          buf: ArrayBuffer
          list: ArrayBuffer[]
          view: Uint8Array
          self?: unknown
        }) => payload.buf.byteLength + payload.list[0].byteLength + payload.view.byteLength,
      }),
      { readinessCheck: false, transfer: true },
    )
    provideTransfer(providerAdapter)

    const buf1 = new ArrayBuffer(8)
    const buf2 = new ArrayBuffer(16)
    const view = new Uint8Array(4)
    const objectValuesSpy = vi.spyOn(Object, 'values')
    const payload: {
      buf: ArrayBuffer
      list: ArrayBuffer[]
      view: Uint8Array
      self?: unknown
    } = {
      buf: buf1,
      list: [buf2],
      view,
    }
    payload.self = payload

    try {
      expect(await injectTransfer(injectorAdapter).upload(payload)).toBe(28)
      expect(transfers).toEqual([[buf1, buf2]])
      expect(objectValuesSpy.mock.calls.some(([arg]) => arg === view)).toBe(false)
    } finally {
      objectValuesSpy.mockRestore()
    }

    const disabledTransfers: Transferable[][] = []
    const disabled = createAdapters({
      onSend: (_message, transfer) => disabledTransfers.push(transfer),
    })
    const [providePlain, injectPlain] = defineProxy(
      () => ({ upload: (buf: ArrayBuffer) => buf.byteLength }),
      { readinessCheck: false, transfer: false },
    )
    providePlain(disabled.providerAdapter)
    expect(await injectPlain(disabled.injectorAdapter).upload(new ArrayBuffer(4))).toBe(4)
    expect(disabledTransfers).toEqual([[]])
  })

  test('should support callbacks, await async callback registration, and clean up callbacks on send failure', async () => {
    const { eventHub, providerAdapter } = createAdapters()
    const asyncInjectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: async (callback) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        onChange: (callback: (value: number) => void) => {
          callback(100)
        },
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const received: number[] = []
    await inject(asyncInjectorAdapter).onChange((value) => received.push(value))
    expect(received).toEqual([100])

    // Sync adapters preserve FIFO order between a callback call and a subsequent call.
    const syncPair = createAdapters()
    const order: string[] = []
    const [provideOrder, injectOrder] = defineProxy(
      () => ({
        onChange: (_cb: () => void) => order.push('onChange'),
        increment: () => order.push('increment'),
      }),
      { readinessCheck: true, readinessInterval: 10, readinessTimeout: 100 },
    )
    provideOrder(syncPair.providerAdapter)
    const syncProxy = injectOrder(syncPair.injectorAdapter)
    await Promise.all([syncProxy.onChange(() => {}), syncProxy.increment()])
    expect(order).toEqual(['onChange', 'increment'])

    const offSpy = vi.fn()
    const failingProxy = inject({
      sendMessage: () => {
        throw new Error('send failed')
      },
      onMessage: () => offSpy,
    })
    await expect(failingProxy.onChange(() => {})).rejects.toThrow('send failed')
    expect(offSpy).toHaveBeenCalledTimes(2)
  })

  test('should support nested proxy (proxy wrapping proxy)', async () => {
    const bg = createAdapters()
    const cs = createAdapters()

    const [provideBg, injectBg] = defineProxy(
      () => ({
        getValue: async () => 42,
        add: async (a: number, b: number) => a + b,
      }),
      { readinessCheck: false },
    )
    provideBg(bg.providerAdapter)
    const bgProxy = injectBg(bg.injectorAdapter)

    const [provideCs, injectCs] = defineProxy(() => bgProxy, { readinessCheck: false })
    provideCs(cs.providerAdapter)
    const pageProxy = injectCs(cs.injectorAdapter)

    expect(await pageProxy.getValue()).toBe(42)
    expect(await pageProxy.add(10, 20)).toBe(30)
  })

  test('should preserve provider-side method receiver on deep detached calls and explicit undefined binding', async () => {
    const { providerAdapter, injectorAdapter } = createAdapters()
    const [provide, inject] = defineProxy(
      () => ({
        value: 1,
        child: {
          value: 10,
          nested: new Counter(100),
          unbound: new Counter(100).getValue.bind(undefined),
        },
      }),
      { readinessCheck: false },
    )

    const target = provide(providerAdapter)
    const proxy = inject(injectorAdapter)

    const nativeGetValue = target.child.nested.getValue
    expect(nativeGetValue()).toBeUndefined()

    const getValue = proxy.child.nested.getValue
    const add = proxy.child.nested.add
    expect(await getValue()).toBe(100)
    expect(await add(2, 3)).toBe(105)
    expect(await getValue()).toBe(105)
    expect(await proxy.child.unbound()).toBeUndefined()
    expect(target.child.value).toBe(10)
    expect(target.value).toBe(1)
  })

  test('should propagate Error, non-Error, and empty-message provider throws as rejections', async () => {
    const { providerAdapter, injectorAdapter } = createAdapters()
    const [provide, inject] = defineProxy(
      () => ({
        throwError: () => {
          throw new Error('boom')
        },
        throwString: () => {
          throw 'string failure'
        },
        throwEmpty: () => {
          throw new Error('')
        },
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)
    await expect(proxy.throwError()).rejects.toThrow('boom')
    await expect(proxy.throwString()).rejects.toThrow('string failure')
    await expect(proxy.throwEmpty()).rejects.toThrow(Error)
  })

  test('should ignore thenable probes and unknown symbols without sending RPC messages', async () => {
    const sendSpy = vi.fn()
    const [, inject] = defineProxy(() => ({ nested: { getValue: () => 42 } }), {
      readinessCheck: false,
    })
    const proxy = inject({ sendMessage: sendSpy, onMessage: vi.fn() })

    expect(await (async () => proxy)()).toBe(proxy)
    expect(await (async () => proxy.nested)()).toBeTruthy()
    expect((proxy as any).then).toBeUndefined()
    expect((proxy.nested as any).then).toBeUndefined()
    expect((proxy as any)[Symbol.toStringTag]).toBeUndefined()
    expect((proxy as any)[Symbol.toPrimitive]).toBeUndefined()
    expect((proxy as any)[Symbol.iterator]).toBeUndefined()
    expect((proxy as any)[Symbol('custom')]).toBeUndefined()
    expect(Object.prototype.toString.call(proxy)).toBe('[object Object]')
    expect(sendSpy).not.toHaveBeenCalled()
  })

  test('should validate readiness and responseTimeout configuration', () => {
    expect(() =>
      defineProxy(() => ({}), { readinessInterval: 1000, readinessTimeout: 500 }),
    ).toThrow('Invalid readiness config')

    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => defineProxy(() => ({}), { responseTimeout: invalid })).toThrow(
        'Invalid responseTimeout config',
      )
    }
  })

  test('should reuse one readinessCheck listener across retries and clean up on timeout or send error', async () => {
    vi.useFakeTimers()
    try {
      const offSpy = vi.fn()
      const onMessageSpy = vi.fn(() => offSpy)
      const sendSpy = vi.fn()
      const [, inject] = defineProxy(() => ({ getValue: () => 1 }), {
        readinessCheck: true,
        readinessInterval: 50,
        readinessTimeout: 180,
      })

      const proxy = inject({ sendMessage: sendSpy, onMessage: onMessageSpy })
      const expectation = expect(proxy.getValue()).rejects.toThrow(
        'Readiness timeout: no response within 180ms.',
      )
      await vi.advanceTimersByTimeAsync(180)
      await expectation

      // Multiple PING retries share 1 readiness listener (+ 1 APPLY listener = 2 total).
      expect(sendSpy.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(onMessageSpy).toHaveBeenCalledTimes(2)
      expect(offSpy).toHaveBeenCalledTimes(2)

      // Async sendMessage failure during readinessCheck rejects and cleans up both listeners.
      const failOffSpy = vi.fn()
      const failProxy = inject({
        sendMessage: async () => {
          throw new Error('ping transport failed')
        },
        onMessage: () => failOffSpy,
      })
      const failExpectation = expect(failProxy.getValue()).rejects.toThrow('ping transport failed')
      await vi.advanceTimersByTimeAsync(0)
      await failExpectation
      expect(failOffSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('should handle responseTimeout defaults, expiration cleanup, and start after readinessCheck', async () => {
    vi.useFakeTimers()
    try {
      // Default responseTimeout = 0 does not time out.
      const defaultPair = createAdapters()
      const [provideNoTimeout, injectNoTimeout] = defineProxy(
        () => ({
          slow: () => new Promise<string>((resolve) => setTimeout(() => resolve('done'), 10_000)),
        }),
        { readinessCheck: false },
      )
      provideNoTimeout(defaultPair.providerAdapter)
      const noTimeoutPending = injectNoTimeout(defaultPair.injectorAdapter).slow()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await noTimeoutPending).toBe('done')

      // Non-zero responseTimeout rejects, detaches response listener, and ignores late responses.
      const offSpy = vi.fn()
      const timeoutPair = createAdapters({ onInjectorOff: offSpy })
      const [provideTimeout, injectTimeout] = defineProxy(
        () => ({
          slow: () => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 300)),
        }),
        { readinessCheck: false, responseTimeout: 100 },
      )
      provideTimeout(timeoutPair.providerAdapter)
      const timeoutExpectation = expect(
        injectTimeout(timeoutPair.injectorAdapter).slow(),
      ).rejects.toThrow('Response timeout: no response within 100ms.')
      await vi.advanceTimersByTimeAsync(100)
      await timeoutExpectation
      expect(offSpy).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(250)

      // responseTimeout starts after readinessCheck and isolates concurrent calls.
      const readyPair = createAdapters()
      const [provideReady, injectReady] = defineProxy(
        () => ({
          delayed: (ms: number, value: string) =>
            new Promise<string>((resolve) => setTimeout(() => resolve(value), ms)),
        }),
        {
          readinessCheck: true,
          readinessInterval: 100,
          readinessTimeout: 500,
          responseTimeout: 150,
        },
      )
      const readyProxy = injectReady(readyPair.injectorAdapter)
      setTimeout(() => provideReady(readyPair.providerAdapter), 250)

      const fast = readyProxy.delayed(100, 'fast-ok')
      const slowExpectation = expect(readyProxy.delayed(220, 'slow-timeout')).rejects.toThrow(
        'Response timeout: no response within 150ms.',
      )
      await vi.advanceTimersByTimeAsync(450)
      expect(await fast).toBe('fast-ok')
      await slowExpectation
    } finally {
      vi.useRealTimers()
    }
  })

  test('should clean up response listener on sync send error and handle early errors during async send', async () => {
    const syncOff = vi.fn()
    const [, injectSync] = defineProxy(() => ({ getValue: () => 1 }), {
      readinessCheck: false,
      responseTimeout: 100,
    })
    await expect(
      injectSync({
        sendMessage: () => {
          throw new Error('transport failed')
        },
        onMessage: () => syncOff,
      }).getValue(),
    ).rejects.toThrow('transport failed')
    expect(syncOff).toHaveBeenCalledTimes(1)

    const { eventHub, providerAdapter } = createAdapters()
    const asyncOff = vi.fn()
    const [provideEarly, injectEarly] = defineProxy(
      () => ({
        fail: () => {
          throw new Error('boom')
        },
      }),
      { readinessCheck: false, responseTimeout: 200 },
    )
    provideEarly(providerAdapter)
    const earlyProxy = injectEarly({
      sendMessage: async (message) => {
        eventHub.emit('injector-to-provider', message)
        await new Promise((resolve) => setTimeout(resolve, 20))
      },
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => {
          asyncOff()
          eventHub.off('provider-to-injector', callback)
        }
      },
    })
    await expect(earlyProxy.fail()).rejects.toThrow('boom')
    expect(asyncOff).toHaveBeenCalledTimes(1)
  })

  test('should format console logs for event and debug levels without duplicating sendMessage', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      // Default ('event') logs 4 matched messages and omits comctx:debug.
      const eventLogger = createLogger()
      const eventPair = createAdapters({
        providerName: 'provider-test',
        injectorName: 'injector-test',
        providerLogger: eventLogger,
        injectorLogger: eventLogger,
      })
      const [provideEvent, injectEvent] = defineProxy(() => ({ getValue: () => 42 }), {
        readinessCheck: false,
      })
      provideEvent(eventPair.providerAdapter)
      expect(await injectEvent(eventPair.injectorAdapter).getValue()).toBe(42)

      const eventHeaders = debugSpy.mock.calls.map(([format]) => String(format))
      expect(eventHeaders).toEqual([
        '%ccomctx:event%c %cinjector%c %csendMessage%c %capply%c',
        '%ccomctx:event%c %cprovider%c %conMessage%c %capply%c',
        '%ccomctx:event%c %cprovider%c %csendMessage%c %capply%c',
        '%ccomctx:event%c %cinjector%c %conMessage%c %capply%c',
      ])
      expect(eventHeaders.some((header) => header.includes('comctx:debug'))).toBe(false)

      // 'debug' logs pre-filter incoming messages with local actor (including ping/pong) and never debug sendMessage.
      debugSpy.mockClear()
      const debugLogger = createLogger({ level: 'debug' })
      const debugPair = createAdapters({
        providerName: 'provider-test',
        injectorName: 'injector-test',
        providerLogger: debugLogger,
        injectorLogger: debugLogger,
      })
      const [provideDebug, injectDebug] = defineProxy(() => ({ getValue: () => 42 }), {
        readinessInterval: 10,
        readinessTimeout: 100,
      })
      provideDebug(debugPair.providerAdapter)
      expect(await injectDebug(debugPair.injectorAdapter).getValue()).toBe(42)

      const debugHeaders = debugSpy.mock.calls.map(([format]) => String(format))
      expect(debugHeaders).toContain('%ccomctx:debug%c %cprovider%c %conMessage%c %cping%c')
      expect(debugHeaders).toContain('%ccomctx:event%c %cprovider%c %conMessage%c %cping%c')
      expect(debugHeaders).toContain('%ccomctx:debug%c %cinjector%c %conMessage%c %cpong%c')
      expect(debugHeaders).toContain('%ccomctx:event%c %cinjector%c %conMessage%c %cpong%c')
      expect(debugHeaders).toContain('%ccomctx:debug%c %cprovider%c %conMessage%c %capply%c')
      expect(
        debugHeaders.some(
          (header) => header.includes('comctx:debug') && header.includes('sendMessage'),
        ),
      ).toBe(false)
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should support per-adapter custom loggers and keep adapters without logger silent', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const providerRecords: LogRecord[] = []
      const { providerAdapter, injectorAdapter } = createAdapters({
        providerName: 'provider-custom',
        providerLogger: (record) => providerRecords.push(record),
      })
      const [provide, inject] = defineProxy(() => ({ getValue: () => 7 }), {
        readinessCheck: false,
      })
      provide(providerAdapter)
      expect(await inject(injectorAdapter).getValue()).toBe(7)

      expect(providerRecords.length).toBeGreaterThan(0)
      expect(providerRecords.every((r) => r.actor === MESSAGE_SENDER_TYPE.PROVIDER)).toBe(true)
      expect(providerRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'event',
            method: 'onMessage',
            message: expect.objectContaining({ type: MESSAGE_TYPE.APPLY, path: ['getValue'] }),
          }),
          expect.objectContaining({
            level: 'event',
            method: 'sendMessage',
            message: expect.objectContaining({ type: MESSAGE_TYPE.APPLY, data: 7 }),
          }),
        ]),
      )
      expect(debugSpy).not.toHaveBeenCalled()
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should allow disposing plain adapters to clean internal listeners without touching provider targets', async () => {
    vi.useFakeTimers()
    try {
      let emitValue: ((value: number) => void) | undefined
      const received: number[] = []
      const plainOffSpy = vi.fn()
      const { providerAdapter, injectorAdapter } = createAdapters({ onInjectorOff: plainOffSpy })
      const [provide, inject] = defineProxy(
        () => ({
          onChange: (cb: (value: number) => void) => {
            emitValue = cb
            cb(1)
          },
        }),
        { readinessCheck: false },
      )
      provide(providerAdapter)

      {
        using plainProxy = inject(injectorAdapter)
        expect((plainProxy as any)[Symbol.asyncDispose]).toBeUndefined()
        await plainProxy.onChange((value) => received.push(value))
        expect(received).toEqual([1])
        plainOffSpy.mockClear()
      }

      expect(plainOffSpy).toHaveBeenCalledTimes(1)
      emitValue?.(2)
      expect(received).toEqual([1])

      // provide returns the raw target unchanged even when given a disposable adapter.
      const providerDisposeSpy = vi.fn()
      const targetInstance = { getValue: () => 1 }
      const [providePlain] = defineProxy(() => targetInstance, { readinessCheck: false })
      const provided = providePlain({
        sendMessage: vi.fn(),
        onMessage: vi.fn(),
        [Symbol.dispose]: providerDisposeSpy,
      })
      expect(provided).toBe(targetInstance)
      expect((provided as any)[Symbol.dispose]).toBeUndefined()
      expect(providerDisposeSpy).not.toHaveBeenCalled()

      // Disposing during an in-flight call cleans up the listener once (no double call on timeout).
      const offSpy = vi.fn()
      const disposeSpy = vi.fn()
      const [, injectInFlight] = defineProxy(() => ({ slow: () => 1 }), {
        readinessCheck: false,
        responseTimeout: 50,
      })
      const proxy = injectInFlight({
        sendMessage: vi.fn(),
        onMessage: () => offSpy,
        [Symbol.dispose]: disposeSpy,
      })
      const expectation = expect(proxy.slow()).rejects.toThrow(
        'Response timeout: no response within 50ms.',
      )
      await Promise.resolve()
      await Promise.resolve()
      proxy[Symbol.dispose]()
      proxy[Symbol.dispose]()
      expect(offSpy).toHaveBeenCalledTimes(1)
      expect(disposeSpy).toHaveBeenCalledTimes(2)

      await vi.advanceTimersByTimeAsync(50)
      await expectation
      expect(offSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('should support sync Symbol.dispose with using, await using fallback, this binding, and finally cleanup', async () => {
    const { eventHub, providerAdapter } = createAdapters()
    const events: string[] = []
    let emitValue: ((value: number) => void) | undefined

    class DisposableAdapter implements Adapter {
      terminated = false
      sendMessage: Adapter['sendMessage'] = (message) =>
        eventHub.emit('injector-to-provider', message)
      onMessage: Adapter['onMessage'] = (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => {
          events.push('off-listener')
          eventHub.off('provider-to-injector', callback)
        }
      };
      [Symbol.dispose]() {
        this.terminated = true
        events.push('adapter-dispose')
      }
    }

    const [provide, inject] = defineProxy(
      () => ({
        nested: {
          onChange: (cb: (value: number) => void) => {
            emitValue = cb
            cb(1)
          },
        },
      }),
      { readinessCheck: false },
    )
    provide(providerAdapter)

    const adapter = new DisposableAdapter()
    const received: number[] = []
    {
      using proxy = inject(adapter)
      expect((proxy as any)[Symbol.asyncDispose]).toBeUndefined()
      expect((proxy.nested as any)[Symbol.dispose]).toBeUndefined()
      expect((proxy.nested as any)[Symbol.asyncDispose]).toBeUndefined()

      await proxy.nested.onChange((value) => received.push(value))
      expect(received).toEqual([1])
      events.length = 0
    }
    expect(adapter.terminated).toBe(true)
    expect(events).toEqual(['off-listener', 'adapter-dispose'])
    emitValue?.(2)
    expect(received).toEqual([1])

    // await using automatically falls back to [Symbol.dispose].
    const fallbackAdapter = new DisposableAdapter()
    {
      await using proxy = inject(fallbackAdapter)
      expect((proxy as any)[Symbol.asyncDispose]).toBeUndefined()
    }
    expect(fallbackAdapter.terminated).toBe(true)

    // Adapter dispose still runs in finally when an offMessage cleanup throws.
    let disposedOnError = false
    const [, injectFailing] = defineProxy(() => ({ ping: () => 1 }), { readinessCheck: false })
    const failingProxy = injectFailing({
      sendMessage: vi.fn(),
      onMessage: () => () => {
        throw new Error('off failed')
      },
      [Symbol.dispose]() {
        disposedOnError = true
      },
    })
    void failingProxy.ping()
    await Promise.resolve()
    expect(() => failingProxy[Symbol.dispose]()).toThrow('off failed')
    expect(disposedOnError).toBe(true)
  })

  test('should support async Symbol.asyncDispose with await using and await listener cleanups first', async () => {
    const { eventHub, providerAdapter } = createAdapters()
    const events: string[] = []

    class AsyncDisposableAdapter implements Adapter {
      terminated = false
      sendMessage: Adapter['sendMessage'] = (message) =>
        eventHub.emit('injector-to-provider', message)
      onMessage: Adapter['onMessage'] = (callback) => {
        eventHub.on('provider-to-injector', callback)
        return async () => {
          await new Promise((resolve) => setTimeout(resolve, 10))
          events.push('async-off')
          eventHub.off('provider-to-injector', callback)
        }
      }
      async [Symbol.asyncDispose]() {
        await new Promise((resolve) => setTimeout(resolve, 10))
        this.terminated = true
        events.push('adapter-async-dispose')
      }
    }

    const [provide, inject] = defineProxy(
      () => ({
        onChange: (cb: (value: number) => void) => cb(10),
      }),
      { readinessCheck: false },
    )
    provide(providerAdapter)

    const adapter = new AsyncDisposableAdapter()
    {
      await using proxy = inject(adapter)
      expect((proxy as any)[Symbol.dispose]).toBeUndefined()
      await proxy.onChange(() => {})
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(events).toEqual(['async-off'])
      events.length = 0
    }
    expect(adapter.terminated).toBe(true)
    expect(events).toEqual(['async-off', 'adapter-async-dispose'])
  })
})
