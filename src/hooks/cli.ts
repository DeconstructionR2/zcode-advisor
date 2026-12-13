import { readFileSync } from 'node:fs'
import { Store } from '../core/state-ledger.ts'
import { dispatch } from './dispatch.ts'

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort())
try {
  const hook = JSON.parse(readFileSync(0, 'utf8'))
  if (process.env.ZCODE_SESSION_ID && hook.session_id !== process.env.ZCODE_SESSION_ID)
    throw Error('Invalid session')
  const store = new Store()
  try {
    process.stdout.write(JSON.stringify(await dispatch({ store }, hook, controller.signal)))
  } finally {
    store.close()
  }
} catch {
  process.stderr.write('Advisor hook unavailable. Check the plugin data directory and configuration.')
  process.exitCode = 1
}
