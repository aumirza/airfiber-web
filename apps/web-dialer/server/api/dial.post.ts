import { defineHandler } from 'nitro/h3'
import { normalizePhoneNumber, tabTokenHeader } from '@airfiber/protocol'
import { dialer } from '../lib/gateway-client'

export default defineHandler(async (event) => {
  const body = (await event.req.json().catch(() => null)) as { number?: unknown } | null
  if (!body || typeof body.number !== 'string') {
    return new Response('Enter a valid phone number', { status: 400 })
  }
  try {
    normalizePhoneNumber(body.number)
  } catch (error) {
    return new Response((error as Error).message, { status: 400 })
  }
  try {
    return await dialer.dial(body.number, event.req.headers.get(tabTokenHeader))
  } catch (error) {
    const err = error as Error & { status?: number }
    return new Response(err.message, { status: err.status ?? 409 })
  }
})
