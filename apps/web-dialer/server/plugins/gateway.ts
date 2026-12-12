import { defineNitroPlugin } from 'nitro/runtime'
import { dialer } from '../lib/gateway-client'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('close', () => dialer.closeAudio())
})
