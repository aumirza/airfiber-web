const readline = require('node:readline')
const wrtc = require('@roamhq/wrtc')

const SAMPLE_RATE = 16000
const TICK_SAMPLES = 160 // 10 ms at 16 kHz
const TICK_BYTES = TICK_SAMPLES * 2 // 320 bytes
const FRAME_BYTES = 640 // 20 ms at 16 kHz mono 16-bit PCM

let peer
let sink
let track
let timer
let playback = Buffer.alloc(0)
let microphone = Buffer.alloc(0)

function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function close() {
  if (timer) clearInterval(timer)
  timer = undefined
  if (sink) sink.stop()
  sink = undefined
  if (track) track.stop()
  track = undefined
  if (peer) peer.close()
  peer = undefined
  playback = Buffer.alloc(0)
  microphone = Buffer.alloc(0)
  emit({ type: 'connection', connected: false })
}

function receiveMicrophone(data) {
  const channels = data.channelCount || 1
  const ratio = data.sampleRate / SAMPLE_RATE
  const frames = data.numberOfFrames || data.samples.length / channels
  const outCount = Math.max(1, Math.floor(frames / ratio))
  const output = Buffer.alloc(outCount * 2)
  for (let i = 0; i < outCount; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(frames, Math.max(start + 1, Math.ceil((i + 1) * ratio)))
    let sum = 0
    let count = 0
    for (let f = start; f < end; f++) {
      let chSum = 0
      const base = f * channels
      for (let ch = 0; ch < channels; ch++) chSum += data.samples[base + ch]
      sum += chSum / channels
      count++
    }
    const clamped = Math.max(-32768, Math.min(32767, Math.round(sum / Math.max(1, count))))
    output.writeInt16LE(clamped, i * 2)
  }
  microphone = Buffer.concat([microphone, output])
  while (microphone.length >= FRAME_BYTES) {
    emit({ type: 'microphone', pcm: microphone.subarray(0, FRAME_BYTES).toString('base64') })
    microphone = microphone.subarray(FRAME_BYTES)
  }
}

function tick(source) {
  const chunk = playback.subarray(0, TICK_BYTES)
  playback = playback.subarray(chunk.length)
  const padded = Buffer.alloc(TICK_BYTES)
  chunk.copy(padded)
  const samples = new Int16Array(TICK_SAMPLES)
  for (let i = 0; i < TICK_SAMPLES; i++) samples[i] = padded.readInt16LE(i * 2)
  source.onData({ samples, sampleRate: SAMPLE_RATE, bitsPerSample: 16, channelCount: 1, numberOfFrames: TICK_SAMPLES })
}

async function offer(id, sdp) {
  close()
  peer = new wrtc.RTCPeerConnection({ iceServers: [] })
  const connection = peer
  const source = new wrtc.nonstandard.RTCAudioSource()
  track = source.createTrack()
  peer.addTrack(track)
  peer.ontrack = (event) => {
    if (event.track.kind !== 'audio') return
    if (sink) sink.stop()
    sink = new wrtc.nonstandard.RTCAudioSink(event.track)
    sink.ondata = receiveMicrophone
  }
  connection.onconnectionstatechange = () => emit({ type: 'connection', connected: connection.connectionState === 'connected' })
  await peer.setRemoteDescription(new wrtc.RTCSessionDescription({ type: 'offer', sdp }))
  await peer.setLocalDescription(await peer.createAnswer())
  if (peer.iceGatheringState !== 'complete') {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('ICE gathering timed out')), 15_000)
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === 'complete') {
          clearTimeout(timeout)
          resolve()
        }
      }
    })
  }
  timer = setInterval(() => tick(source), 10)
  emit({ type: 'answer', id, sdp: peer.localDescription.sdp })
}

const input = readline.createInterface({ input: process.stdin })
input.on('line', (line) => {
  try {
    const message = JSON.parse(line)
    if (message.type === 'close') close()
    else if (message.type === 'speaker' && typeof message.pcm === 'string') {
      const pcm = Buffer.from(message.pcm, 'base64')
      if (pcm.length === FRAME_BYTES && playback.length < 32000) playback = Buffer.concat([playback, pcm])
    } else if (message.type === 'offer' && typeof message.id === 'number' && typeof message.sdp === 'string') {
      offer(message.id, message.sdp).catch((error) => emit({ type: 'error', id: message.id, message: error.message }))
    }
  } catch {
    /* Ignore malformed parent commands. */
  }
})
input.on('close', () => {
  close()
  process.exit(0)
})
