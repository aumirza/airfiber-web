import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { createWavHeader, PCM_16K_FRAME_BYTES, PCM_16K_SAMPLE_RATE } from '@airfiber/protocol'

/**
 * Records dual-channel 16 kHz stereo WAV (left = remote caller, right = API outbound audio).
 */
export class StereoCallRecorder {
  private fd: number | undefined
  private dataBytes = 0
  private outboundQueue: Buffer[] = []

  constructor(readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    this.fd = openSync(filePath, 'w', 0o600)
    writeSync(this.fd, createWavHeader(0, PCM_16K_SAMPLE_RATE, 2))
  }

  pushOutbound(pcm16k: Buffer) {
    if (this.fd === undefined || pcm16k.length === 0) return
    if (this.outboundQueue.length < 200) {
      this.outboundQueue.push(pcm16k)
    }
  }

  clearOutbound() {
    this.outboundQueue = []
  }

  /**
   * Driven by inbound 20 ms remote caller frames so left and right stay time-aligned.
   */
  pushInbound(inbound16k: Buffer) {
    if (this.fd === undefined || inbound16k.length === 0) return
    const outbound = this.outboundQueue.shift() ?? Buffer.alloc(inbound16k.length)
    const sampleCount = Math.floor(inbound16k.length / 2)
    const stereo = Buffer.allocUnsafe(sampleCount * 4)
    for (let i = 0; i < sampleCount; i++) {
      const left = inbound16k.readInt16LE(i * 2)
      const right = i * 2 + 2 <= outbound.length ? outbound.readInt16LE(i * 2) : 0
      stereo.writeInt16LE(left, i * 4)
      stereo.writeInt16LE(right, i * 4 + 2)
    }
    writeSync(this.fd, stereo)
    this.dataBytes += stereo.length
  }

  close(): string | null {
    if (this.fd === undefined) return this.filePath
    const fd = this.fd
    this.fd = undefined
    // Flush any remaining outbound frames paired with silence on left
    while (this.outboundQueue.length > 0) {
      this.pushInbound(Buffer.alloc(PCM_16K_FRAME_BYTES))
    }
    try {
      const header = createWavHeader(this.dataBytes, PCM_16K_SAMPLE_RATE, 2)
      writeSync(fd, header, 0, header.length, 0)
    } finally {
      closeSync(fd)
    }
    return this.filePath
  }
}
