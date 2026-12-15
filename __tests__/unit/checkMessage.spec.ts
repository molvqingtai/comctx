import { test, describe, expect } from 'vitest'
import { checkMessage, MESSAGE_TYPE, MESSAGE_SENDER_TYPE } from 'comctx'
import type { Message } from 'comctx'

describe('checkMessage', () => {
  const validMessage: Message = {
    type: MESSAGE_TYPE.APPLY,
    id: 'test-id',
    path: ['method'],
    sender: { type: MESSAGE_SENDER_TYPE.INJECTOR },
    meta: {},
    namespace: '__comctx__',
    timeStamp: Date.now(),
  }

  test('should return true for valid messages', () => {
    expect(checkMessage(validMessage)).toBe(true)
    expect(
      checkMessage({
        ...validMessage,
        sender: { type: MESSAGE_SENDER_TYPE.PROVIDER, name: 'worker' },
        callbackIds: ['cb-1'],
        args: [1, 'a'],
        error: '',
      }),
    ).toBe(true)
  })

  test('should return false for invalid messages', () => {
    const invalidMessages: unknown[] = [
      undefined,
      null,
      {},
      { ...validMessage, type: 'invalid' },
      { ...validMessage, id: '' },
      { ...validMessage, path: 'method' },
      { ...validMessage, path: ['method', 1] },
      { ...validMessage, sender: 'injector' },
      { ...validMessage, sender: { type: 'unknown' } },
      { ...validMessage, sender: { type: MESSAGE_SENDER_TYPE.INJECTOR, name: 1 } },
      { ...validMessage, callbackIds: [1] },
      { ...validMessage, args: 'not-array' },
      { ...validMessage, error: 123 },
      { ...validMessage, meta: null },
      { ...validMessage, namespace: '' },
      { ...validMessage, timeStamp: 0 },
      { ...validMessage, timeStamp: Number.NaN },
    ]

    for (const message of invalidMessages) {
      expect(checkMessage(message as Partial<Message>)).toBe(false)
    }
  })
})
