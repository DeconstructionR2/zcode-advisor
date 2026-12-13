import { load } from './loader.ts'
// Reuse zcode-pro's already running browser debugger. Never start another host.
await load(Number(process.env.ZCODEPRO_CDP_PORT ?? 9333))
