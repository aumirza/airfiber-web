import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PCM_16K_FRAME_BYTES } from '@airfiber/protocol'

type Answer = { type: 'answer'; sdp: string }

export class RtcBridge {
  private worker: ChildProcessWithoutNullStreams | undefined
  private stdout = ''
  private nextId = 1
  private pending = new Map<number, { resolve: (value: Answer) => void; reject: (error: Error) => void }>()
  private isConnected = false

  constructor(private sendMicrophone: (pcm16k: Buffer) => void) {}

  get connected() {
    return this.isConnected
  }

  private start() {
    if (this.worker) return
    const binary = process.env.NODE_BIN || 'node'
    const fallbackScript = fileURLToPath(new URL('../rtc-worker.cjs', import.meta.url))
    const script = process.env.RTC_WORKER_PATH || fallbackScript
    const worker = spawn(binary, [script], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.worker = worker
    worker.stdout.setEncoding('utf8')
    worker.stdout.on('data', (chunk: string) => {
      if (this.worker === worker) this.receive(chunk)
    })
    worker.stderr.on('data', () => {
      /* Do not log WebRTC internals. */
    })
    const stopped = () => {
      if (this.worker === worker) this.close()
    }
    worker.stdin.on('error', stopped)
    worker.on('error', stopped)
    worker.on('exit', stopped)
  }

  private receive(chunk: string) {
    this.stdout += chunk
    if (this.stdout.length > 2_000_000) {
      this.worker?.kill()
      return
    }
    let end: number
    while ((end = this.stdout.indexOf('\n')) !== -1) {
      const line = this.stdout.slice(0, end)
      this.stdout = this.stdout.slice(end + 1)
      try {
        const message = JSON.parse(line) as {
          type: string
          id?: number
          sdp?: string
          pcm?: string
          connected?: boolean
          message?: string
        }
        if (message.type === 'microphone' && typeof message.pcm === 'string') {
          this.sendMicrophone(Buffer.from(message.pcm, 'base64'))
        } else if (message.type === 'connection') {
          this.isConnected = Boolean(message.connected)
        } else if (typeof message.id === 'number') {
          const request = this.pending.get(message.id)
          if (!request) continue
          this.pending.delete(message.id)
          if (message.type === 'answer' && typeof message.sdp === 'string') {
            request.resolve({ type: 'answer', sdp: message.sdp })
          } else {
            request.reject(new Error(message.message || 'Browser audio negotiation failed'))
          }
        }
      } catch {
        /* Discard malformed worker output. */
      }
    }
  }

  private send(message: object) {
    if (!this.worker?.stdin.writable) throw new Error('Browser audio worker is unavailable')
    this.worker.stdin.write(`${JSON.stringify(message)}\n`)
  }

  receiveSpeaker(pcm16k: Buffer) {
    if (this.isConnected && pcm16k.length === PCM_16K_FRAME_BYTES) {
      this.send({ type: 'speaker', pcm: pcm16k.toString('base64') })
    }
  }

  async offer(sdp: string) {
    this.close()
    this.start()
    const id = this.nextId++
    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Browser audio negotiation timed out'))
      }, 20_000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      try {
        this.send({ type: 'offer', id, sdp })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  close() {
    const worker = this.worker
    this.worker = undefined
    this.isConnected = false
    this.stdout = ''
    for (const request of this.pending.values()) request.reject(new Error('Browser audio worker stopped'))
    this.pending.clear()
    worker?.kill()
  }
}
