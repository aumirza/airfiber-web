import { defineHandler } from 'nitro/h3'
import { dialer } from '../lib/gateway-client'

export default defineHandler(() => dialer.health())
