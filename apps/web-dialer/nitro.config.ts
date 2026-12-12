import { defineNitroConfig } from 'nitro/config'

export default defineNitroConfig({
  preset: 'bun',
  scanDirs: ['./server'],
  compatibilityDate: '2026-12-02',
})
