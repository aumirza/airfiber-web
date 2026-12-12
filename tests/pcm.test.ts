import { expect, test } from 'bun:test'
import {
  AudioPacer,
  PCM_16K_FRAME_BYTES,
  createWavHeader,
  decodeToPcm16k,
  downsample16kTo8k,
  encodeFromPcm16k,
  parseWavToPcm16k,
  upsample8kTo16k,
} from '@airfiber/protocol'

test('16kHz PCM <-> mulaw_8000 round-trip preserves length and signal polarity', () => {
  // Generate a 20 ms 400 Hz sine wave at 16 kHz (320 samples = 640 bytes)
  const pcm16k = Buffer.alloc(PCM_16K_FRAME_BYTES)
  for (let i = 0; i < 320; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 400 * i) / 16000) * 12000)
    pcm16k.writeInt16LE(val, i * 2)
  }

  const down8k = downsample16kTo8k(pcm16k)
  expect(down8k.length).toBe(320) // 160 samples * 2 bytes

  const mulaw = encodeFromPcm16k(pcm16k, 'mulaw_8000')
  expect(mulaw.length).toBe(160) // 1 byte per 8 kHz sample

  const restored = decodeToPcm16k(mulaw, 'mulaw_8000')
  expect(restored.length).toBe(PCM_16K_FRAME_BYTES)

  const up16k = upsample8kTo16k(down8k)
  expect(up16k.length).toBe(PCM_16K_FRAME_BYTES)
  // Peak sample near 1/4 period (i = 10 -> 400 Hz @ 16 kHz) should stay strongly positive
  expect(restored.readInt16LE(10 * 2)).toBeGreaterThan(5000)
})

test('WAV header creation and parsing round-trips 16kHz PCM', () => {
  const body = Buffer.alloc(PCM_16K_FRAME_BYTES)
  body.writeInt16LE(12345, 0)
  body.writeInt16LE(-12345, 2)
  const wav = Buffer.concat([createWavHeader(body.length, 16000, 1), body])
  const parsed = parseWavToPcm16k(wav)
  expect(parsed.length).toBe(PCM_16K_FRAME_BYTES)
  expect(parsed.readInt16LE(0)).toBe(12345)
  expect(parsed.readInt16LE(2)).toBe(-12345)
})

test('AudioPacer emits 20ms frames, fires marks after audio, and flushes immediately on clear()', async () => {
  const frames: Buffer[] = []
  const marks: string[] = []
  let drained = false

  const pacer = new AudioPacer(
    (frame) => frames.push(frame),
    (name) => marks.push(name),
    () => {
      drained = true
    },
    5,
  )

  pacer.pushAudio(Buffer.alloc(PCM_16K_FRAME_BYTES * 2, 1))
  pacer.pushMark('chunk-1')
  await Bun.sleep(40)
  expect(frames).toHaveLength(2)
  expect(marks).toEqual(['chunk-1'])
  expect(drained).toBe(true)

  // Verify instant clear() drops queued frames and marks
  pacer.pushAudio(Buffer.alloc(PCM_16K_FRAME_BYTES * 20, 2))
  pacer.pushMark('never-fired')
  pacer.clear()
  await Bun.sleep(25)
  expect(frames).toHaveLength(2)
  expect(marks).toEqual(['chunk-1'])
  pacer.close()
})
