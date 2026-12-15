import safeInstanceOf from './safeInstanceOf'

const TRANSFERABLES = [
  'ArrayBuffer',
  'MessagePort',
  'ImageBitmap',
  'OffscreenCanvas',
  'AudioData',
  'VideoFrame',
  'RTCDataChannel',
  'MediaSourceHandle',
  'MIDIAccess',
  'MediaStreamTrack',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
] as const

// Helper function to extract transferable objects
const extractTransfer = <T>(target: T): Transferable[] => {
  const visited = new WeakSet()

  const extract = (value: unknown): Transferable[] => {
    if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || visited.has(value)) {
      return []
    }

    visited.add(value)

    if (TRANSFERABLES.some((name) => safeInstanceOf(value, globalThis[name]))) {
      return [value as Transferable]
    }

    return (Array.isArray(value) ? value : Object.values(value)).flatMap(extract)
  }

  return extract(target)
}

export default extractTransfer
