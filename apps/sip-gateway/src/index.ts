import { GatewayEngine } from './engine'
import { createGatewayServer } from './server'

const engine = new GatewayEngine()
engine.start()

const gateway = createGatewayServer(engine, {
  port: Number(process.env.GATEWAY_PORT || 8087),
  hostname: process.env.GATEWAY_HOST || '0.0.0.0',
  secret: process.env.GATEWAY_SECRET,
})

console.info(`[sip-gateway] Listening on http://${process.env.GATEWAY_HOST || '0.0.0.0'}:${gateway.port}`)

const shutdown = () => {
  gateway.stop()
  engine.stop()
  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
