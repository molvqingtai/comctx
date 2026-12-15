import { test, describe, expect, vi } from 'vitest'
import { createLogger, defineProxy, MESSAGE_SENDER_TYPE, MESSAGE_TYPE } from 'comctx'
import type { Adapter, LogRecord } from 'comctx'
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

describe('defineProxy', () => {
  test('should communicate between provider and injector', async () => {
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        getValue: async () => 42,
        add: async (a: number, b: number) => a + b,
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)

    const result = await proxy.getValue()
    expect(result).toBe(42)

    const sum = await proxy.add(10, 20)
    expect(sum).toBe(30)
  })

  test('should throw error for invalid readiness config', () => {
    expect(() => {
      defineProxy(() => ({}), {
        readinessInterval: 1000,
        readinessTimeout: 500,
      })
    }).toThrow('Invalid readiness config')
  })

  test('should not cache provider target by default', () => {
    const mockAdapter: Adapter = {
      sendMessage: vi.fn(),
      onMessage: vi.fn(),
    }
    const context = vi.fn((value: number) => ({ value }))
    const [provide] = defineProxy(context, { readinessCheck: false })

    const firstTarget = provide(mockAdapter, 1)
    const secondTarget = provide(mockAdapter, 2)

    expect(context).toHaveBeenCalledTimes(2)
    expect(firstTarget).toEqual({ value: 1 })
    expect(secondTarget).toEqual({ value: 2 })
    expect(secondTarget).not.toBe(firstTarget)
  })

  test('should not cache injector proxy by default', () => {
    const mockAdapter: Adapter = {
      sendMessage: vi.fn(),
      onMessage: vi.fn(),
    }
    const [, inject] = defineProxy(() => ({ getValue: () => 1 }), { readinessCheck: false })

    const firstProxy = inject(mockAdapter)
    const secondProxy = inject(mockAdapter)

    expect(firstProxy).not.toBe(secondProxy)
  })

  test('should support callback functions', async () => {
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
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
    const proxy = inject(injectorAdapter)

    const mockCallback = vi.fn()
    proxy.onChange(mockCallback)

    await vi.waitFor(() => {
      expect(mockCallback).toHaveBeenCalledWith(100)
    })
  })

  test('should timeout when provider is unavailable', async () => {
    const injectorAdapter: Adapter = {
      sendMessage: vi.fn(),
      onMessage: vi.fn(),
    }

    const [, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessCheck: true,
      readinessInterval: 100,
      readinessTimeout: 200,
    })

    const proxy = inject(injectorAdapter)

    await expect(proxy.getValue()).rejects.toThrow('Readiness timeout: no response within 200ms.')
  })

  test('should support nested proxy (proxy wrapping proxy)', async () => {
    const backgroundEventHub = new EventHub()
    const contentScriptEventHub = new EventHub()

    // Background <-> Content Script adapters
    const backgroundProviderAdapter: Adapter = {
      sendMessage: (message) => backgroundEventHub.emit('background-to-content-script', message),
      onMessage: (callback) => {
        backgroundEventHub.on('content-script-to-background', callback)
        return () => backgroundEventHub.off('content-script-to-background', callback)
      },
    }

    const backgroundInjectorAdapter: Adapter = {
      sendMessage: (message) => backgroundEventHub.emit('content-script-to-background', message),
      onMessage: (callback) => {
        backgroundEventHub.on('background-to-content-script', callback)
        return () => backgroundEventHub.off('background-to-content-script', callback)
      },
    }

    // Content Script <-> Page adapters
    const contentScriptProviderAdapter: Adapter = {
      sendMessage: (message) => contentScriptEventHub.emit('content-script-to-page', message),
      onMessage: (callback) => {
        contentScriptEventHub.on('page-to-content-script', callback)
        return () => contentScriptEventHub.off('page-to-content-script', callback)
      },
    }

    const pageInjectorAdapter: Adapter = {
      sendMessage: (message) => contentScriptEventHub.emit('page-to-content-script', message),
      onMessage: (callback) => {
        contentScriptEventHub.on('content-script-to-page', callback)
        return () => contentScriptEventHub.off('content-script-to-page', callback)
      },
    }

    // Background provides actual implementation
    const [provideBackground, injectBackground] = defineProxy(
      () => ({
        getValue: async () => 42,
        add: async (a: number, b: number) => a + b,
      }),
      { readinessCheck: false },
    )

    provideBackground(backgroundProviderAdapter)
    const backgroundProxy = injectBackground(backgroundInjectorAdapter)

    // Content Script bridges background proxy to page
    const [provideContentScript, injectContentScript] = defineProxy(() => backgroundProxy, {
      readinessCheck: false,
    })

    provideContentScript(contentScriptProviderAdapter)
    const pageProxy = injectContentScript(pageInjectorAdapter)

    // Page calls through the chain: Page -> Content Script -> Background
    const result = await pageProxy.getValue()
    expect(result).toBe(42)

    const sum = await pageProxy.add(10, 20)
    expect(sum).toBe(30)
  })

  test('should keep detached proxy methods bound unlike native class methods', async () => {
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        value: 1,
        child: {
          value: 10,
          nested: new Counter(100),
        },
      }),
      { readinessCheck: false },
    )

    const target = provide(providerAdapter)
    const proxy = inject(injectorAdapter)

    const nativeResult = target.child.nested.getValue()
    expect(nativeResult).toBe(100)

    // Native class methods lose their receiver when detached.
    const nativeGetValue = target.child.nested.getValue
    const nativeAdd = target.child.nested.add
    expect(nativeGetValue()).toBeUndefined()
    await expect(nativeAdd(2, 3)).rejects.toThrow(TypeError)

    const result = await proxy.child.nested.getValue()
    expect(result).toBe(nativeResult)

    // RPC methods retain their provider-side receiver through the stored path.
    const getValue = proxy.child.nested.getValue
    const add = proxy.child.nested.add

    const detachedResult = await getValue()
    expect(detachedResult).toBe(100)

    const sum = await add(2, 3)
    expect(sum).toBe(105)

    const updatedResult = await getValue()
    expect(updatedResult).toBe(105)
    expect(target.child.value).toBe(10)
    expect(target.value).toBe(1)
  })

  test('should preserve undefined this in bound class methods', async () => {
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        foo: {
          bar: {
            getValue: new Counter(100).getValue.bind(undefined),
          },
        },
      }),
      { readinessCheck: false },
    )

    const target = provide(providerAdapter)
    const proxy = inject(injectorAdapter)

    const expected = target.foo.bar.getValue()
    expect(expected).toBeUndefined()

    const result = await proxy.foo.bar.getValue()
    expect(result).toBe(expected)
  })

  test('should support deep property access', async () => {
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        foo: {
          bar: {
            getValue: async () => 123,
          },
        },
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)

    const result = await proxy.foo.bar.getValue()
    expect(result).toBe(123)
  })

  test('should log event traffic by default without duplicating sendMessage', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const eventHub = new EventHub()

    const logger = createLogger()

    const providerAdapter: Adapter = {
      name: 'provider-test',
      logger,
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      name: 'injector-test',
      logger,
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessCheck: false,
    })

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      await expect(proxy.getValue()).resolves.toBe(42)
      expect(debugSpy).toHaveBeenCalledTimes(4)
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cinjector%c %csendMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #0891b2; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #f97316; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cprovider%c %conMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #8b5cf6; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #22c55e; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cprovider%c %csendMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #8b5cf6; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #f97316; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.PROVIDER,
            name: 'provider-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
          data: 42,
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cinjector%c %conMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #0891b2; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #22c55e; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.PROVIDER,
            name: 'provider-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
          data: 42,
        }),
      )
      expect(debugSpy.mock.calls.some(([format]) => String(format).includes('comctx:debug'))).toBe(
        false,
      )
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should log onMessage actor instead of message sender for ping/pong at debug level', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const eventHub = new EventHub()

    const logger = createLogger({ level: 'debug' })

    const providerAdapter: Adapter = {
      name: 'provider-test',
      logger,
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      name: 'injector-test',
      logger,
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessInterval: 10,
      readinessTimeout: 100,
    })

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      await expect(proxy.getValue()).resolves.toBe(42)
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:debug%c %cprovider%c %conMessage%c %cping%c',
        'color: #0ea5e9',
        '',
        'color: #8b5cf6',
        '',
        'color: #22c55e',
        '',
        'color: #eab308',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.PING,
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cprovider%c %conMessage%c %cping%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #8b5cf6; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #22c55e; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #eab308',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.PING,
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:debug%c %cinjector%c %conMessage%c %cpong%c',
        'color: #0ea5e9',
        '',
        'color: #0891b2',
        '',
        'color: #22c55e',
        '',
        'color: #14b8a6',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.PROVIDER,
            name: 'provider-test',
          }),
          type: MESSAGE_TYPE.PONG,
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cinjector%c %conMessage%c %cpong%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #0891b2; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #22c55e; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #14b8a6',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.PROVIDER,
            name: 'provider-test',
          }),
          type: MESSAGE_TYPE.PONG,
        }),
      )
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should filter logs to event level when level is event', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const eventHub = new EventHub()

    const logger = createLogger({ level: 'event' })

    const providerAdapter: Adapter = {
      name: 'provider-test',
      logger,
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      name: 'injector-test',
      logger,
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessCheck: false,
    })

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      await expect(proxy.getValue()).resolves.toBe(42)
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cinjector%c %csendMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #0891b2; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #f97316; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
        }),
      )
      expect(debugSpy.mock.calls.some(([format]) => String(format).includes('comctx:debug'))).toBe(
        false,
      )
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should include both debug and event logs without duplicate sendMessage at debug level', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const eventHub = new EventHub()

    const logger = createLogger({ level: 'debug' })

    const providerAdapter: Adapter = {
      name: 'provider-test',
      logger,
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      name: 'injector-test',
      logger,
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessCheck: false,
    })

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      await expect(proxy.getValue()).resolves.toBe(42)
      expect(debugSpy).toHaveBeenCalledTimes(6)
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:debug%c %cprovider%c %conMessage%c %capply%c',
        'color: #0ea5e9',
        '',
        'color: #8b5cf6',
        '',
        'color: #22c55e',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
        }),
      )
      expect(debugSpy).toHaveBeenCalledWith(
        '%ccomctx:event%c %cinjector%c %csendMessage%c %capply%c',
        'color: #fff; background: #0ea5e9; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #0891b2; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #fff; background: #f97316; border-radius: 3px; padding: 1px 4px;',
        '',
        'color: #2563eb',
        '',
        expect.objectContaining({
          sender: expect.objectContaining({
            type: MESSAGE_SENDER_TYPE.INJECTOR,
            name: 'injector-test',
          }),
          type: MESSAGE_TYPE.APPLY,
          path: ['getValue'],
        }),
      )
      expect(
        debugSpy.mock.calls.some(
          ([format]) =>
            String(format).includes('comctx:debug') && String(format).includes('sendMessage'),
        ),
      ).toBe(false)
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should throw error for invalid responseTimeout config', () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => {
        defineProxy(() => ({}), {
          responseTimeout: invalid,
        })
      }).toThrow('Invalid responseTimeout config')
    }
  })

  test('should not time out when responseTimeout is 0 by default', async () => {
    vi.useFakeTimers()
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        slow: () =>
          new Promise<string>((resolve) => {
            setTimeout(() => resolve('done'), 10_000)
          }),
      }),
      { readinessCheck: false },
    )

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      const pending = proxy.slow()
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(pending).resolves.toBe('done')
    } finally {
      vi.useRealTimers()
    }
  })

  test('should reject on responseTimeout, clean up response listener, and ignore late responses', async () => {
    vi.useFakeTimers()
    const eventHub = new EventHub()
    const offSpy = vi.fn()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => {
          offSpy()
          eventHub.off('provider-to-injector', callback)
        }
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        nested: {
          slow: () =>
            new Promise<string>((resolve) => {
              setTimeout(() => resolve('late-result'), 300)
            }),
        },
      }),
      { readinessCheck: false, responseTimeout: 100 },
    )

    try {
      provide(providerAdapter)
      const proxy = inject(injectorAdapter)

      const pending = proxy.nested.slow()
      const expectation = expect(pending).rejects.toThrow(
        'Response timeout: no response within 100ms.',
      )

      await vi.advanceTimersByTimeAsync(100)
      await expectation
      expect(offSpy).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(250)
    } finally {
      vi.useRealTimers()
    }
  })

  test('should start responseTimeout after readinessCheck and isolate concurrent calls', async () => {
    vi.useFakeTimers()
    const eventHub = new EventHub()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        delayed: (ms: number, value: string) =>
          new Promise<string>((resolve) => {
            setTimeout(() => resolve(value), ms)
          }),
      }),
      {
        readinessCheck: true,
        readinessInterval: 100,
        readinessTimeout: 500,
        responseTimeout: 150,
      },
    )

    try {
      const proxy = inject(injectorAdapter)

      // Provider comes online after 250ms (> responseTimeout 150ms, < readinessTimeout 500ms).
      setTimeout(() => provide(providerAdapter), 250)

      const fast = proxy.delayed(100, 'fast-ok')
      const slow = proxy.delayed(220, 'slow-timeout')
      const slowExpectation = expect(slow).rejects.toThrow(
        'Response timeout: no response within 150ms.',
      )

      await vi.advanceTimersByTimeAsync(450)
      await expect(fast).resolves.toBe('fast-ok')
      await slowExpectation
    } finally {
      vi.useRealTimers()
    }
  })

  test('should clean up response listener when sendMessage fails', async () => {
    const offSpy = vi.fn()
    const injectorAdapter: Adapter = {
      sendMessage: () => {
        throw new Error('transport failed')
      },
      onMessage: () => offSpy,
    }

    const [, inject] = defineProxy(() => ({ getValue: () => 1 }), {
      readinessCheck: false,
      responseTimeout: 100,
    })

    const proxy = inject(injectorAdapter)
    await expect(proxy.getValue()).rejects.toThrow('transport failed')
    expect(offSpy).toHaveBeenCalledTimes(1)
  })

  test('should propagate early error response without unhandled rejection when async sendMessage is still pending', async () => {
    const eventHub = new EventHub()
    const offSpy = vi.fn()

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      sendMessage: async (message) => {
        eventHub.emit('injector-to-provider', message)
        await new Promise((resolve) => setTimeout(resolve, 20))
      },
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => {
          offSpy()
          eventHub.off('provider-to-injector', callback)
        }
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        fail: () => {
          throw new Error('boom')
        },
      }),
      { readinessCheck: false, responseTimeout: 200 },
    )

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)
    await expect(proxy.fail()).rejects.toThrow('boom')
    expect(offSpy).toHaveBeenCalledTimes(1)
  })

  test('should reject and clean up when readinessCheck sendMessage rejects asynchronously', async () => {
    const offSpy = vi.fn()
    const injectorAdapter: Adapter = {
      sendMessage: async () => {
        throw new Error('ping transport failed')
      },
      onMessage: () => offSpy,
    }

    const [, inject] = defineProxy(() => ({ getValue: () => 1 }), {
      readinessCheck: true,
      readinessInterval: 50,
      readinessTimeout: 200,
    })

    const proxy = inject(injectorAdapter)
    await expect(proxy.getValue()).rejects.toThrow('ping transport failed')
    expect(offSpy).toHaveBeenCalledTimes(2)
  })

  test('should support per-adapter custom loggers and stay silent on adapters without logger', async () => {
    const eventHub = new EventHub()
    const providerRecords: LogRecord[] = []
    const injectorRecords: LogRecord[] = []

    const providerAdapter: Adapter = {
      name: 'provider-custom',
      logger: (record) => providerRecords.push(record),
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

    const injectorAdapter: Adapter = {
      name: 'injector-custom',
      logger: (record) => injectorRecords.push(record),
      sendMessage: (message) => eventHub.emit('injector-to-provider', message),
      onMessage: (callback) => {
        eventHub.on('provider-to-injector', callback)
        return () => eventHub.off('provider-to-injector', callback)
      },
    }

    const [provide, inject] = defineProxy(() => ({ getValue: () => 42 }), {
      readinessCheck: false,
    })

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)
    await expect(proxy.getValue()).resolves.toBe(42)

    expect(providerRecords.length).toBeGreaterThan(0)
    expect(injectorRecords.length).toBeGreaterThan(0)
    expect(providerRecords.every((record) => record.actor === MESSAGE_SENDER_TYPE.PROVIDER)).toBe(
      true,
    )
    expect(injectorRecords.every((record) => record.actor === MESSAGE_SENDER_TYPE.INJECTOR)).toBe(
      true,
    )
    expect(injectorRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'event',
          method: 'sendMessage',
          actor: MESSAGE_SENDER_TYPE.INJECTOR,
          message: expect.objectContaining({ type: MESSAGE_TYPE.APPLY, path: ['getValue'] }),
        }),
      ]),
    )
    expect(providerRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'event',
          method: 'onMessage',
          actor: MESSAGE_SENDER_TYPE.PROVIDER,
          message: expect.objectContaining({ type: MESSAGE_TYPE.APPLY, path: ['getValue'] }),
        }),
      ]),
    )

    // Single-side logging: only provider logs, injector stays silent
    const singleSideHub = new EventHub()
    const onlyProviderRecords: LogRecord[] = []
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const [provideSingle, injectSingle] = defineProxy(() => ({ getValue: () => 7 }), {
        readinessCheck: false,
      })
      provideSingle({
        logger: (record) => onlyProviderRecords.push(record),
        sendMessage: (message) => singleSideHub.emit('p2i', message),
        onMessage: (cb) => {
          singleSideHub.on('i2p', cb)
          return () => singleSideHub.off('i2p', cb)
        },
      })
      const silentProxy = injectSingle({
        sendMessage: (message) => singleSideHub.emit('i2p', message),
        onMessage: (cb) => {
          singleSideHub.on('p2i', cb)
          return () => singleSideHub.off('p2i', cb)
        },
      })
      await expect(silentProxy.getValue()).resolves.toBe(7)
      expect(onlyProviderRecords.length).toBeGreaterThan(0)
      expect(
        onlyProviderRecords.every((record) => record.actor === MESSAGE_SENDER_TYPE.PROVIDER),
      ).toBe(true)
      expect(debugSpy).not.toHaveBeenCalled()
    } finally {
      debugSpy.mockRestore()
    }
  })

  test('should support sync Symbol.dispose on adapter with using, await using fallback, this binding, and listener cleanup', async () => {
    const eventHub = new EventHub()
    const events: string[] = []
    let emitValue: ((value: number) => void) | undefined

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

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

    // Callback listener has been detached on dispose.
    emitValue?.(2)
    expect(received).toEqual([1])

    // await using automatically falls back to [Symbol.dispose].
    const fallbackAdapter = new DisposableAdapter()
    {
      await using proxy = inject(fallbackAdapter)
      expect((proxy as any)[Symbol.asyncDispose]).toBeUndefined()
    }
    expect(fallbackAdapter.terminated).toBe(true)
  })

  test('should support async Symbol.asyncDispose with await using and run adapter cleanup in finally', async () => {
    const eventHub = new EventHub()
    const events: string[] = []

    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('provider-to-injector', message),
      onMessage: (callback) => {
        eventHub.on('injector-to-provider', callback)
        return () => eventHub.off('injector-to-provider', callback)
      },
    }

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
        onChange: (cb: (value: number) => void) => {
          cb(10)
        },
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

    // Adapter dispose still runs in finally when an offMessage cleanup throws.
    let disposedOnError = false
    const failingOffAdapter = {
      sendMessage: vi.fn(),
      onMessage: () => () => {
        throw new Error('off failed')
      },
      [Symbol.dispose]() {
        disposedOnError = true
      },
    } satisfies Adapter

    const [, injectFailing] = defineProxy(() => ({ ping: () => 1 }), { readinessCheck: false })
    const failingProxy = injectFailing(failingOffAdapter)
    void failingProxy.ping()
    await Promise.resolve()
    expect(() => failingProxy[Symbol.dispose]()).toThrow('off failed')
    expect(disposedOnError).toBe(true)
  })

  test('should return undefined for dispose symbols on non-disposable adapters and clean in-flight listener once', async () => {
    vi.useFakeTimers()
    try {
      const sendSpy = vi.fn()
      const plainAdapter: Adapter = {
        sendMessage: sendSpy,
        onMessage: vi.fn(),
      }
      const [, injectPlain] = defineProxy(() => ({ getValue: () => 1 }), { readinessCheck: false })
      const plainProxy = injectPlain(plainAdapter)

      expect((plainProxy as any)[Symbol.dispose]).toBeUndefined()
      expect((plainProxy as any)[Symbol.asyncDispose]).toBeUndefined()
      expect(sendSpy).not.toHaveBeenCalled()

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
      const inFlightAdapter = {
        sendMessage: vi.fn(),
        onMessage: () => offSpy,
        [Symbol.dispose]: disposeSpy,
      } satisfies Adapter

      const [, injectInFlight] = defineProxy(() => ({ slow: () => 1 }), {
        readinessCheck: false,
        responseTimeout: 50,
      })
      const proxy = injectInFlight(inFlightAdapter)
      const pending = proxy.slow()
      const expectation = expect(pending).rejects.toThrow(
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

  test('should reuse one readinessCheck listener across retries', async () => {
    vi.useFakeTimers()
    try {
      const onMessageSpy = vi.fn(() => offSpy)
      const offSpy = vi.fn()
      const sendSpy = vi.fn()
      const [, inject] = defineProxy(() => ({ getValue: () => 1 }), {
        readinessCheck: true,
        readinessInterval: 50,
        readinessTimeout: 180,
      })

      const proxy = inject({ sendMessage: sendSpy, onMessage: onMessageSpy })
      const pending = proxy.getValue()
      const expectation = expect(pending).rejects.toThrow(
        'Readiness timeout: no response within 180ms.',
      )

      await vi.advanceTimersByTimeAsync(180)
      await expectation

      // Multiple PING retries share 1 readiness listener (+ 1 APPLY listener = 2 total).
      expect(sendSpy.mock.calls.length).toBeGreaterThanOrEqual(3)
      expect(onMessageSpy).toHaveBeenCalledTimes(2)
      expect(offSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('should await async callback onMessage before sendMessage and clean up callback listeners when sendMessage fails', async () => {
    const eventHub = new EventHub()
    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('p2i', message),
      onMessage: (callback) => {
        eventHub.on('i2p', callback)
        return () => eventHub.off('i2p', callback)
      },
    }
    const asyncInjectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('i2p', message),
      onMessage: async (callback) => {
        await new Promise((resolve) => setTimeout(resolve, 15))
        eventHub.on('p2i', callback)
        return () => eventHub.off('p2i', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        subscribe: (cb: (value: string) => void) => {
          cb('immediate')
        },
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const received: string[] = []
    await inject(asyncInjectorAdapter).subscribe((value) => received.push(value))
    expect(received).toEqual(['immediate'])

    // Failed sendMessage cleans up registered callback listeners.
    const callbackOff = vi.fn()
    const failingProxy = inject({
      sendMessage: () => {
        throw new Error('send failed')
      },
      onMessage: () => callbackOff,
    })
    await expect(failingProxy.subscribe(() => {})).rejects.toThrow('send failed')
    expect(callbackOff).toHaveBeenCalledTimes(2)
  })

  test('should propagate non-Error and empty-message provider throws as rejections', async () => {
    const eventHub = new EventHub()
    const providerAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('p2i', message),
      onMessage: (callback) => {
        eventHub.on('i2p', callback)
        return () => eventHub.off('i2p', callback)
      },
    }
    const injectorAdapter: Adapter = {
      sendMessage: (message) => eventHub.emit('i2p', message),
      onMessage: (callback) => {
        eventHub.on('p2i', callback)
        return () => eventHub.off('p2i', callback)
      },
    }

    const [provide, inject] = defineProxy(
      () => ({
        throwString: () => {
          throw 'string failure'
        },
        throwEmptyError: () => {
          throw new Error('')
        },
      }),
      { readinessCheck: false },
    )

    provide(providerAdapter)
    const proxy = inject(injectorAdapter)
    await expect(proxy.throwString()).rejects.toThrow('string failure')
    await expect(proxy.throwEmptyError()).rejects.toThrow(Error)
  })
})
