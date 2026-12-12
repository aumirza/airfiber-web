import { defineHandler } from 'nitro/h3'
import { tabTokenHeader } from '@airfiber/protocol'
import { dialer } from '../lib/gateway-client'

export default defineHandler(async (event) => {
  event.res.headers.set('Cache-Control', 'no-store')
  try {
    return await dialer.statusFor(event.req.headers.get(tabTokenHeader))
  } catch (error) {
    return new Response((error as Error).message || 'SIP gateway unavailable', { status: 503 })
  }
})
