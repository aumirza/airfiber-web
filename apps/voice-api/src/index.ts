import { createVoiceApiServer } from './server'

const api = createVoiceApiServer()
console.info(`[voice-api] Listening on http://${process.env.VOICE_API_HOST || '0.0.0.0'}:${api.port}`)

const shutdown = () => {
  api.stop()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
