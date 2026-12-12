import type { MediaEncoding } from './api'

export const PCM_16K_SAMPLE_RATE = 16000
export const PCM_8K_SAMPLE_RATE = 8000
export const PCM_16K_FRAME_SAMPLES = 320 // 20 ms at 16 kHz
export const PCM_16K_FRAME_BYTES = PCM_16K_FRAME_SAMPLES * 2 // 640 bytes
export const PCM_8K_FRAME_SAMPLES = 160 // 20 ms at 8 kHz
export const PCM_8K_FRAME_BYTES = PCM_8K_FRAME_SAMPLES * 2 // 320 bytes

const MULAW_BIAS = 0x84
const MULAW_CLIP = 32635

// Standard ITU-T G.711 µ-law decode lookup table
const MULAW_DECODE_TABLE = new Int16Array(256)
for (let i = 0; i < 256; i++) {
  const mu = ~i & 0xff
  const sign = mu & 0x80
  const exponent = (mu >> 4) & 0x07
  const mantissa = mu & 0x0f
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent
  sample -= MULAW_BIAS
  MULAW_DECODE_TABLE[i] = sign ? -sample : sample
}

export function linearToMulawSample(sample: number): number {
  let sign = 0
  let s = sample
  if (s < 0) {
    sign = 0x80
    s = -s
  }
  if (s > MULAW_CLIP) s = MULAW_CLIP
  s += MULAW_BIAS

  let exponent = 7
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent--
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f
  return ~(sign | (exponent << 4) | mantissa) & 0xff
}

export function mulawToLinearSample(byte: number): number {
  return MULAW_DECODE_TABLE[byte & 0xff]
}

export function pcm8kToMulaw(pcm8k: Buffer): Buffer {
  const count = Math.floor(pcm8k.length / 2)
  const out = Buffer.allocUnsafe(count)
  for (let i = 0; i < count; i++) {
    out[i] = linearToMulawSample(pcm8k.readInt16LE(i * 2))
  }
  return out
}

export function mulawToPcm8k(mulaw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(mulaw.length * 2)
  for (let i = 0; i < mulaw.length; i++) {
    out.writeInt16LE(mulawToLinearSample(mulaw[i]), i * 2)
  }
  return out
}

/**
 * Downsamples 16 kHz 16-bit LE mono PCM to 8 kHz using a 5-tap low-pass FIR filter
 * ([0.1, 0.2, 0.4, 0.2, 0.1]) before 2:1 decimation to suppress aliasing.
 */
export function downsample16kTo8k(pcm16k: Buffer): Buffer {
  const inSamples = Math.floor(pcm16k.length / 2)
  const outSamples = Math.floor(inSamples / 2)
  const out = Buffer.allocUnsafe(outSamples * 2)
  const read = (idx: number) => {
    const clamped = idx < 0 ? 0 : idx >= inSamples ? inSamples - 1 : idx
    return pcm16k.readInt16LE(clamped * 2)
  }
  for (let i = 0; i < outSamples; i++) {
    const c = i * 2
    const filtered =
      0.1 * read(c - 2) +
      0.2 * read(c - 1) +
      0.4 * read(c) +
      0.2 * read(c + 1) +
      0.1 * read(c + 2)
    const clamped = Math.max(-32768, Math.min(32767, Math.round(filtered)))
    out.writeInt16LE(clamped, i * 2)
  }
  return out
}

/**
 * Upsamples 8 kHz 16-bit LE mono PCM to 16 kHz using linear interpolation.
 */
export function upsample8kTo16k(pcm8k: Buffer): Buffer {
  const inSamples = Math.floor(pcm8k.length / 2)
  if (inSamples === 0) return Buffer.alloc(0)
  const out = Buffer.allocUnsafe(inSamples * 4)
  for (let i = 0; i < inSamples; i++) {
    const current = pcm8k.readInt16LE(i * 2)
    const next = i + 1 < inSamples ? pcm8k.readInt16LE((i + 1) * 2) : current
    out.writeInt16LE(current, i * 4)
    out.writeInt16LE(Math.round((current + next) / 2), i * 4 + 2)
  }
  return out
}

export function encodeFromPcm16k(pcm16k: Buffer, encoding: MediaEncoding): Buffer {
  if (encoding === 'pcm_16000') return pcm16k
  return pcm8kToMulaw(downsample16kTo8k(pcm16k))
}

export function decodeToPcm16k(payload: Buffer, encoding: MediaEncoding): Buffer {
  if (encoding === 'pcm_16000') return payload
  return upsample8kTo16k(mulawToPcm8k(payload))
}

/**
 * Resamples arbitrary 16-bit signed LE PCM (mono or interleaved stereo) to 16 kHz mono.
 */
export function resampleToPcm16k(pcm: Buffer, sourceRate: number, channels = 1): Buffer {
  const totalFrames = Math.floor(pcm.length / (2 * channels))
  if (totalFrames === 0) return Buffer.alloc(0)
  if (sourceRate === PCM_16K_SAMPLE_RATE && channels === 1) return pcm

  // Mix down to mono first
  const mono = new Float32Array(totalFrames)
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0
    for (let ch = 0; ch < channels; ch++) {
      sum += pcm.readInt16LE((f * channels + ch) * 2)
    }
    mono[f] = sum / channels
  }

  if (sourceRate === PCM_16K_SAMPLE_RATE) {
    const out = Buffer.allocUnsafe(totalFrames * 2)
    for (let i = 0; i < totalFrames; i++) {
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mono[i]))), i * 2)
    }
    return out
  }

  const ratio = sourceRate / PCM_16K_SAMPLE_RATE
  const outFrames = Math.max(1, Math.floor(totalFrames / ratio))
  const out = Buffer.allocUnsafe(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    const srcPos = i * ratio
    let val: number
    if (ratio >= 1.5) {
      // Boxcar average over the source window to reduce aliasing when downsampling
      const start = Math.floor(srcPos)
      const end = Math.min(totalFrames, Math.max(start + 1, Math.ceil((i + 1) * ratio)))
      let acc = 0
      for (let j = start; j < end; j++) acc += mono[j]
      val = acc / (end - start)
    } else {
      // Linear interpolation when upsampling
      const idx = Math.floor(srcPos)
      const frac = srcPos - idx
      const a = mono[Math.min(idx, totalFrames - 1)]
      const b = mono[Math.min(idx + 1, totalFrames - 1)]
      val = a + (b - a) * frac
    }
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(val))), i * 2)
  }
  return out
}

export interface ParsedWav {
  sampleRate: number
  channels: number
  bitsPerSample: number
  audioFormat: number // 1 = PCM, 7 = µ-law
  data: Buffer
}

/**
 * Parses a standard RIFF WAV buffer (16-bit PCM or 8-bit µ-law) into 16 kHz mono PCM.
 */
export function parseWavToPcm16k(buffer: Buffer): Buffer {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Expected a valid RIFF WAVE file')
  }
  let offset = 12
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let bitsPerSample = 0
  let data: Buffer | undefined

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4)
    const chunkSize = buffer.readUInt32LE(offset + 4)
    const chunkStart = offset + 8
    const chunkEnd = Math.min(buffer.length, chunkStart + chunkSize)
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = buffer.readUInt16LE(chunkStart)
      channels = buffer.readUInt16LE(chunkStart + 2)
      sampleRate = buffer.readUInt32LE(chunkStart + 4)
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14)
    } else if (chunkId === 'data') {
      data = buffer.subarray(chunkStart, chunkEnd)
    }
    offset = chunkStart + chunkSize + (chunkSize % 2)
  }

  if (!data || !sampleRate || !channels) {
    throw new Error('WAV file is missing fmt or data chunk')
  }
  if (audioFormat === 7 && bitsPerSample === 8) {
    const pcm = mulawToPcm8k(data)
    return resampleToPcm16k(pcm, sampleRate, channels)
  }
  if (audioFormat === 1 && bitsPerSample === 16) {
    return resampleToPcm16k(data, sampleRate, channels)
  }
  throw new Error(`Unsupported WAV format (audioFormat=${audioFormat}, bitsPerSample=${bitsPerSample})`)
}

/**
 * Creates a standard 44-byte RIFF WAVE header for 16-bit PCM audio.
 */
export function createWavHeader(dataBytes: number, sampleRate = PCM_16K_SAMPLE_RATE, channels = 1): Buffer {
  const header = Buffer.alloc(44)
  const byteRate = sampleRate * channels * 2
  const blockAlign = channels * 2
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataBytes, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataBytes, 40)
  return header
}

type QueueItem =
  | { kind: 'audio'; pcm: Buffer }
  | { kind: 'mark'; name: string }

/**
 * 20 ms 16 kHz PCM pacing buffer with mark completion callbacks and instant clear() for barge-in.
 */
export class AudioPacer {
  private items: QueueItem[] = []
  private remainder: Buffer = Buffer.alloc(0)
  private timer: ReturnType<typeof setInterval> | undefined
  private closed = false

  constructor(
    private readonly onFrame: (frame640: Buffer) => void,
    private readonly onMark?: (name: string) => void,
    private readonly onDrain?: () => void,
    private readonly frameIntervalMs = 20,
  ) {}

  get queuedBytes(): number {
    let bytes = this.remainder.length
    for (const item of this.items) {
      if (item.kind === 'audio') bytes += item.pcm.length
    }
    return bytes
  }

  get idle(): boolean {
    return this.items.length === 0 && this.remainder.length === 0
  }

  pushAudio(pcm16k: Buffer) {
    if (this.closed || pcm16k.length === 0) return
    this.items.push({ kind: 'audio', pcm: pcm16k })
    this.ensureTimer()
  }

  pushMark(name: string) {
    if (this.closed) return
    if (this.idle) {
      this.onMark?.(name)
      return
    }
    this.items.push({ kind: 'mark', name })
    this.ensureTimer()
  }

  /**
   * Immediately flushes all pending audio and marks (used for barge-in / clear).
   */
  clear() {
    this.items = []
    this.remainder = Buffer.alloc(0)
    this.stopTimer()
  }

  close() {
    this.closed = true
    this.clear()
  }

  /**
   * Flushes any trailing partial frame (<640 bytes) padded with silence and fires trailing marks.
   */
  flushPartial() {
    if (this.remainder.length > 0 && this.remainder.length < PCM_16K_FRAME_BYTES) {
      const padded = Buffer.alloc(PCM_16K_FRAME_BYTES)
      this.remainder.copy(padded)
      this.remainder = Buffer.alloc(0)
      this.onFrame(padded)
    }
    this.emitLeadingMarks()
  }

  private ensureTimer() {
    if (this.timer || this.closed) return
    this.timer = setInterval(() => this.tick(), this.frameIntervalMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  private stopTimer() {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  private emitLeadingMarks() {
    while (this.items.length > 0 && this.items[0].kind === 'mark' && this.remainder.length === 0) {
      const item = this.items.shift()!
      if (item.kind === 'mark') this.onMark?.(item.name)
    }
  }

  private tick() {
    if (this.closed) {
      this.stopTimer()
      return
    }
    this.emitLeadingMarks()

    while (this.remainder.length < PCM_16K_FRAME_BYTES && this.items.length > 0 && this.items[0].kind === 'audio') {
      const next = this.items.shift()!
      if (next.kind === 'audio') {
        this.remainder = this.remainder.length === 0 ? next.pcm : Buffer.concat([this.remainder, next.pcm])
      }
    }

    if (this.remainder.length >= PCM_16K_FRAME_BYTES) {
      const frame = this.remainder.subarray(0, PCM_16K_FRAME_BYTES)
      this.remainder = this.remainder.subarray(PCM_16K_FRAME_BYTES)
      this.onFrame(frame)
    } else if (this.remainder.length > 0) {
      // Final partial frame before a mark or end of stream — pad with silence
      const padded = Buffer.alloc(PCM_16K_FRAME_BYTES)
      this.remainder.copy(padded)
      this.remainder = Buffer.alloc(0)
      this.onFrame(padded)
    }

    this.emitLeadingMarks()

    if (this.idle) {
      this.stopTimer()
      this.onDrain?.()
    }
  }
}
