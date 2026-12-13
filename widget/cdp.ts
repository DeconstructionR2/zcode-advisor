import { load } from './loader.ts'
const port = process.argv.find((arg) => arg.startsWith('--port='))?.slice(7)
if (!port) throw Error('Usage: node cdp.mjs --port=9335 [--once]')
await load(Number(port))
