# Comctx

Use RPC to communicate easily across contexts in any JavaScript environment.

[![version](https://img.shields.io/github/v/release/molvqingtai/comctx)](https://www.npmjs.com/package/comctx) [![JSR](https://jsr.io/badges/@comctx/comctx)](https://jsr.io/@comctx/comctx) [![workflow](https://github.com/molvqingtai/comctx/actions/workflows/ci.yml/badge.svg)](https://github.com/molvqingtai/comctx/actions) [![download](https://img.shields.io/npm/dw/comctx)](https://www.npmjs.com/package/comctx) [![npm package minimized gzipped size](https://img.shields.io/bundlejs/size/comctx)](https://www.npmjs.com/package/comctx) [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/molvqingtai/comctx)

```shell
$ pnpm install comctx
```

## ✨Introduction

[Comctx](https://github.com/molvqingtai/comctx) aims to solve the communication problem between different contexts in a JavaScript environment. [Comctx](https://github.com/molvqingtai/comctx) has a similar goal to [Comlink](https://github.com/GoogleChromeLabs/comlink), but it's not reinventing the wheel, as [Comlink](https://github.com/GoogleChromeLabs/comlink) relies on [MessagePort](https://developer.mozilla.org/en-US/docs/Web/API/MessagePort), which is limited in some environments ([Issues: 438](https://github.com/GoogleChromeLabs/comlink/issues/438)).

[Comctx](https://github.com/molvqingtai/comctx) enables flexible adaptation to different environments, such as: Web Workers, Browser Extensions, iframes, Electron, etc., making cross-context communication never easier.

https://github.com/user-attachments/assets/d1601b54-2669-45d7-b1e5-9bbde1186856

## 💡Features

- **Environment Agnostic** - Works across Web Workers, Browser Extensions, iframes, Electron, and more
- **Bidirectional Communication** - Method calls & callback support
- **Zero Copy** - Automatic extraction and zero-copy transfer of transferable objects
- **Type Safety** - Full TypeScript integration
- **Lightweight** - 2KB gzipped core
- **Fault Tolerance** - Connection readiness checks

## 🚀 Quick Start

**Define Shared Service**

```typescript
import { defineProxy } from 'comctx'

class Counter {
  public value: number
  constructor(initialValue: number = 0) {
    this.value = initialValue
  }
  async getValue() {
    return this.value
  }
  async onChange(callback: (value: number) => void) {
    let oldValue = this.value
    setInterval(() => {
      const newValue = this.value
      if (oldValue !== newValue) {
        callback(newValue)
        oldValue = newValue
      }
    })
  }
  async increment() {
    return ++this.value
  }
  async decrement() {
    return --this.value
  }
}

export const [provideCounter, injectCounter] = defineProxy(() => new Counter(), {
  namespace: '__comctx-example__',
})
```

**Define Adapter**

```typescript
import type { Adapter, SendMessage, OnMessage } from 'comctx'

export default class CustomAdapter implements Adapter {
  // Implement message sending
  sendMessage: SendMessage = (message) => {
    postMessage(message)
  }
  // Implement message listener
  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)
    addEventListener('message', handler)
    return () => removeEventListener('message', handler)
  }
}
```

**Provider (Service Provider)**

```typescript
// Provider side, typically for web-workers, background, etc.
import CustomAdapter from 'CustomAdapter'
import { provideCounter } from './shared'

const originCounter = provideCounter(new CustomAdapter())

originCounter.onChange(console.log)
```

**Injector (Service Injector)**

```typescript
// Injector side, typically for the main page, content-script, etc.
import CustomAdapter from 'CustomAdapter'
import { injectCounter } from './shared'

const proxyCounter = injectCounter(new CustomAdapter())

// Support for callbacks
proxyCounter.onChange(console.log)

// Transparently call remote methods
await proxyCounter.increment()
const count = await proxyCounter.getValue()
```

- `originCounter` and `proxyCounter` share the same `Counter` instance. `proxyCounter` is a virtual proxy that forwards requests to the `Counter` on the provider side, while `originCounter` directly references the `Counter` itself.

- The injector side cannot directly use `get` and `set`; it must interact with `Counter` via asynchronous methods, but callbacks are supported.

- Since the injector is a virtual proxy, reflective operations such as `Reflect.has(proxyCounter, 'key')` do not behave like they would on a normal local object. Treat the injector as a method-call surface only.

- `provideCounter` and `injectCounter` require user-defined adapters for different environments that implement `onMessage` and `sendMessage` methods.

## Debug logging

Enable logging per adapter while developing adapters or cross-context flows using the exported `createLogger` helper:

```typescript
import { createLogger, type Adapter, type OnMessage, type SendMessage } from 'comctx'

class CustomAdapter implements Adapter {
  name = 'custom-adapter'
  logger = import.meta.env.DEV ? createLogger() : undefined

  sendMessage: SendMessage = (message, transfer) => {
    // ...
  }

  onMessage: OnMessage = (callback) => {
    // ...
  }
}
```

**Options & Custom Loggers**

`Adapter.logger` accepts:

```typescript
logger?: Logger
```

- Because `logger` lives on each `Adapter`, different environments (for example Electron main vs renderer, or Worker vs main thread) can configure their own logger or enable logging on one side only.
- Omit `logger` to disable logging with zero overhead, and `createLogger` is tree-shaken when unused.
- `createLogger()` (default `level: 'event'`) logs matched Comctx event `sendMessage` and `onMessage` traffic without duplicates.
- `createLogger({ level: 'debug' })` logs `event` records plus raw pre-filter incoming `onMessage` frames for adapter troubleshooting.
- Any custom `(record: LogRecord) => void` function can be assigned to `adapter.logger` to integrate with your own logger.

## 🧩 Advanced Usage

### Separate Inject and Provide Definitions

For multi-package architectures, you can define inject and provide proxies separately to avoid bundling shared code in both packages.

By default, both provider and injector would bundle the same implementation code, but the injector only needs it for type safety:

```typescript
// packages/provider/src/index.ts
import { defineProxy } from 'comctx'
import { Counter } from './shared'

export const [provideCounter] = defineProxy(() => new Counter(), {
  namespace: '__comctx-example__',
})
```

```typescript
// packages/injector/src/index.ts
import { defineProxy } from 'comctx'
import type { Counter } from './shared'

// Since the injector side is a virtual proxy that doesn't actually run, we can pass an empty object
export const [, injectCounter] = defineProxy(() => ({}) as Counter, {
  namespace: '__comctx-example__',
})
```

### Transfer and Transferable Objects

By default, every method parameter, return value and object property value is copied ([structured cloning](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm)). Comctx performs no internal serialization and natively supports [transferable objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects).

If you want a value to be transferred rather than copied — provided the value is or contains a [Transferable](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects#supported_objects) — you can enable the `transfer` option. When enabled, transferable objects are automatically extracted and transferred using zero-copy semantics:

```typescript
import { defineProxy } from 'comctx'
import { streamText } from 'ai'
import { openai } from '@ai-sdk/openai'

class AiService {
  async translate(text: string, targetLanguage: string) {
    const result = await streamText({
      model: openai('gpt-4o-mini'),
      prompt: `Translate to ${targetLanguage}:\n${text}`,
    })
    return result.textStream // ReadableStream is transferable when transfer is enabled
  }
}

export const [provideAi, injectAi] = defineProxy(() => new AiService(), {
  namespace: '__worker-transfer-example__',
  transfer: true, // Automatically extract and transfer transferable objects
})

// Usage - receive transferred ReadableStream from an AI translation
const ai = injectAi(adapter)
const stream = await ai.translate('Hello world', 'zh-CN')
for await (const chunk of stream) {
  console.log(chunk)
}
```

#### Adapter Implementation

When transfer is enabled, transferable objects are automatically extracted from messages and passed as the transfer parameter to `SendMessage`:

```typescript
// Transfer-enabled adapter
export default class TransferAdapter implements Adapter {
  sendMessage: SendMessage = (message, transfer) => {
    this.worker.postMessage(message, transfer)
  }
  // ... rest of implementation
}
```

### Prefer comlink-style APIs? Or migrating from Comlink?

[Comctx](https://github.com/molvqingtai/comctx)'s elegant API design makes it easy to build your own layer with an API similar to [Comlink](https://github.com/GoogleChromeLabs/comlink). The following example is inspired by [`@wordpress/worker-threads`](https://github.com/WordPress/gutenberg/tree/trunk/packages/worker-threads):

**comlink.ts**

```typescript
import { defineProxy, type Adapter, type OnMessage, type SendMessage } from 'comctx'

type WorkerEndpoint = Pick<Worker, 'postMessage' | 'addEventListener' | 'removeEventListener'> &
  Partial<Pick<Worker, 'terminate'>>

class WorkerAdapter implements Adapter {
  constructor(
    private worker: WorkerEndpoint,
    public name?: string,
  ) {}

  sendMessage: SendMessage = (message, transfer) => {
    this.worker.postMessage(message, transfer)
  }

  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)
    this.worker.addEventListener('message', handler)
    return () => this.worker.removeEventListener('message', handler)
  }

  [Symbol.dispose] = () => {
    this.worker.terminate?.()
  }
}

export function wrap<T extends object>(worker: Worker) {
  const [, inject] = defineProxy(() => ({}) as T, {
    namespace: '__comlink_like__',
    readinessCheck: false,
    transfer: true,
  })

  return inject(new WorkerAdapter(worker))
}

export function expose<T extends object>(target: T) {
  const [provide] = defineProxy(() => target, {
    namespace: '__comlink_like__',
    readinessCheck: false,
    transfer: true,
  })

  provide(new WorkerAdapter(self))
}
```

**worker.ts**

```typescript
import { expose } from './comlink'

const api = {
  async increment(value: number) {
    return value + 1
  },
}

expose(api)

export type WorkerAPI = typeof api
```

**main.ts**

```typescript
import { wrap } from './comlink'
import type { WorkerAPI } from './worker'

const worker = new Worker(new URL('./worker.ts', import.meta.url), {
  type: 'module',
})

{
  using api = wrap<WorkerAPI>(worker)
  console.log(await api.increment(1))
}
// Leaving the block detaches listeners and terminates the worker
// (or call `api[Symbol.dispose]()` manually).
```

## 🔌 Adapter Interface

To adapt to different communication channels, implement the following interface:

```typescript
interface Adapter<T extends MessageMeta = MessageMeta> {
  /** Optional adapter name for debug logs and message diagnostics */
  name?: string

  /** Optional per-adapter logger (use `createLogger()` or a custom `Logger`) */
  logger?: Logger

  /** Send a message to the other side */
  sendMessage: (message: Message<T>, transfer: Transferable[]) => MaybePromise<void>

  /** Register a message listener */
  onMessage: (callback: (message?: Partial<Message<T>>) => void) => MaybePromise<OffMessage | void>

  /** Optional synchronous resource cleanup (enables `using proxy = inject(adapter)`) */
  [Symbol.dispose]?: () => void

  /** Optional asynchronous resource cleanup (enables `await using proxy = inject(adapter)`) */
  [Symbol.asyncDispose]?: () => PromiseLike<void>
}
```

Every proxy returned by `inject(adapter)` is `Disposable` by default, so `using proxy = inject(adapter)` always detaches internal Comctx listeners (including callback listeners) on scope exit—even on shared-channel adapters that do not implement `[Symbol.dispose]`. If an adapter also implements `[Symbol.dispose]` or `[Symbol.asyncDispose]` (for example calling `worker.terminate()`), Comctx invokes it after detaching internal listeners:

```typescript
// Synchronous cleanup (`[Symbol.dispose]`)
{
  using counter = injectCounter(new WorkerAdapter(worker))
  await counter.increment()
}

// Asynchronous cleanup (`[Symbol.asyncDispose]`, e.g. Node.js worker_threads)
{
  await using service = injectService(new NodeWorkerAdapter(worker))
  await service.compute()
}
```

**Note:** [AsyncIterable](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncIterator) is not a [Transferable](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) and cannot be sent across workers. Wrap it with [ReadableStream.from](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/from_static) before returning or sending it so it can be transferred.

## 📖Examples

- [web-worker-example](https://github.com/molvqingtai/comctx/tree/master/examples/web-worker)
- [shared-worker-example](https://github.com/molvqingtai/comctx/tree/master/examples/shared-worker)
- [service-worker-example](https://github.com/molvqingtai/comctx/tree/master/examples/service-worker)
- [worker-transfer-example](https://github.com/molvqingtai/comctx/tree/master/examples/worker-transfer)
- [browser-extension-example](https://github.com/molvqingtai/comctx/tree/master/examples/browser-extension)
- [iframe-example](https://github.com/molvqingtai/comctx/tree/master/examples/iframe)

### Web Worker

This is an example of communication between the main page and a web worker.

see: [web-worker-example](https://github.com/molvqingtai/comctx/tree/master/examples/web-worker)

**WorkerAdapter.ts**

```typescript
import { Adapter, SendMessage, OnMessage } from 'comctx'

export type WorkerEndpoint = Pick<
  Worker,
  'postMessage' | 'addEventListener' | 'removeEventListener'
>

export default class WorkerAdapter implements Adapter {
  constructor(
    private worker: WorkerEndpoint,
    public name?: string,
  ) {}

  sendMessage: SendMessage = (message, transfer) => {
    this.worker.postMessage(message, transfer)
  }

  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)
    this.worker.addEventListener('message', handler)
    return () => this.worker.removeEventListener('message', handler)
  }
}
```

**web-worker.ts**

```typescript
import { provideCounter } from './shared'
import WorkerAdapter from './WorkerAdapter'

const counter = provideCounter(new WorkerAdapter(self, 'web-worker-provider'))

counter.onChange((value) => {
  console.log('WebWorker Value:', value)
})
```

**main.ts**

```typescript
import { injectCounter } from './shared'
import WorkerAdapter from './WorkerAdapter'

const worker = new Worker(new URL('./web-worker.ts', import.meta.url), { type: 'module' })
const counter = injectCounter(new WorkerAdapter(worker, 'web-worker-injector'))

counter.onChange((value) => {
  console.log('WebWorker Value:', value) // 1,0
})

await counter.getValue() // 0

await counter.increment() // 1

await counter.decrement() // 0
```

### Browser Extension

This is an example of communication between the content-script and background script.

see: [browser-extension-example](https://github.com/molvqingtai/comctx/tree/master/examples/browser-extension)

**InjectAdapter.ts**

```typescript
import browser from 'webextension-polyfill'
import { Adapter, Message, SendMessage, OnMessage } from 'comctx'

export interface MessageMeta {
  url: string
}

export default class InjectAdapter implements Adapter<MessageMeta> {
  sendMessage: SendMessage<MessageMeta> = (message) => {
    browser.runtime.sendMessage(browser.runtime.id, {
      ...message,
      meta: { url: document.location.href },
    })
  }
  onMessage: OnMessage<MessageMeta> = (callback) => {
    const handler = (message?: Partial<Message<MessageMeta>>) => {
      callback(message)
    }
    browser.runtime.onMessage.addListener(handler)
    return () => browser.runtime.onMessage.removeListener(handler)
  }
}
```

**ProvideAdapter.ts**

```typescript
import browser from 'webextension-polyfill'
import { Adapter, Message, SendMessage, OnMessage } from 'comctx'

export interface MessageMeta {
  url: string
}

export default class ProvideAdapter implements Adapter<MessageMeta> {
  sendMessage: SendMessage<MessageMeta> = async (message) => {
    const tabs = await browser.tabs.query({ url: message.meta.url })
    tabs.map((tab) => browser.tabs.sendMessage(tab.id!, message))
  }

  onMessage: OnMessage<MessageMeta> = (callback) => {
    const handler = (message?: Partial<Message<MessageMeta>>) => {
      callback(message)
    }
    browser.runtime.onMessage.addListener(handler)
    return () => browser.runtime.onMessage.removeListener(handler)
  }
}
```

**background.ts**

```typescript
import { provideCounter } from './shared'
import ProvideAdapter from './ProvideAdapter'

const counter = provideCounter(new ProvideAdapter())

counter.onChange((value) => {
  console.log('Background Value:', value) // 1,0
})
```

**content-script.ts**

```typescript
import { injectCounter } from './shared'
import InjectAdapter from './InjectAdapter'

const counter = injectCounter(new InjectAdapter())

counter.onChange((value) => {
  console.log('Background Value:', value) // 1,0
})

await counter.getValue() // 0

await counter.increment() // 1

await counter.decrement() // 0
```

### IFrame

This is an example of communication between the main page and an iframe.

see: [iframe-example](https://github.com/molvqingtai/comctx/tree/master/examples/iframe)

**WindowAdapter.ts**

```typescript
import { Adapter, SendMessage, OnMessage } from 'comctx'

export type WindowEndpoint = Pick<
  Window,
  'postMessage' | 'addEventListener' | 'removeEventListener'
>

export default class WindowAdapter implements Adapter {
  constructor(
    private window: WindowEndpoint,
    public name?: string,
    private targetOrigin = '*',
  ) {}

  sendMessage: SendMessage = (message) => {
    this.window.postMessage(message, this.targetOrigin)
  }

  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)
    this.window.addEventListener('message', handler)
    return () => this.window.removeEventListener('message', handler)
  }
}
```

**iframe.ts**

```typescript
import { provideCounter } from './shared'
import WindowAdapter from './WindowAdapter'

const counter = provideCounter(new WindowAdapter(window.parent, 'iframe-provider'))

counter.onChange((value) => {
  console.log('iframe Value:', value) // 1,0
})
```

**main.ts**

```typescript
import { injectCounter } from './shared'
import WindowAdapter from './WindowAdapter'

const counter = injectCounter(new WindowAdapter(window, 'iframe-injector'))

counter.onChange((value) => {
  console.log('iframe Value:', value) // 1,0
})

await counter.getValue() // 0

await counter.increment() // 1

await counter.decrement() // 0
```

## 🩷Thanks

The inspiration for this project comes from [@webext-core/proxy-service](https://webext-core.aklinker1.io/proxy-service/installation/), but [Comctx](https://github.com/molvqingtai/comctx) aims to be a better version of it.

## 📃License

This project is licensed under the MIT License - see the [LICENSE](https://github.com/molvqingtai/comctx/blob/master/LICENSE) file for details
