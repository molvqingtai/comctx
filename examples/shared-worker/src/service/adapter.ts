import { Adapter, createLogger, SendMessage, OnMessage } from 'comctx'

declare const self: SharedWorkerGlobalScope

export class ProvideAdapter implements Adapter {
  name = 'shared-worker-provider'
  logger = import.meta.env.DEV ? createLogger() : undefined
  private clients = new Set<MessagePort>()

  sendMessage: SendMessage = (message) => {
    this.clients.forEach((client) => client.postMessage(message))
  }

  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)

    self.addEventListener('connect', (event: MessageEvent) => {
      const [port] = event.ports
      port.addEventListener('message', handler)
      port.addEventListener('close', () => this.clients.delete(port))
      port.start()
      this.clients.add(port)
    })

    return () => {
      this.clients.forEach((client) => client.removeEventListener('message', handler))
      this.clients.clear()
    }
  }
}

export class InjectAdapter implements Adapter {
  name = 'shared-worker-injector'
  logger = import.meta.env.DEV ? createLogger() : undefined
  worker: SharedWorker

  constructor(path: string | URL) {
    this.worker = new SharedWorker(path, { type: 'module' })
    this.worker.port.start()
  }
  sendMessage: SendMessage = (message) => {
    this.worker.port.postMessage(message)
  }
  onMessage: OnMessage = (callback) => {
    const handler = (event: MessageEvent) => callback(event.data)
    this.worker.port.addEventListener('message', handler)
    return () => {
      this.worker.port.removeEventListener('message', handler)
    }
  }
}
