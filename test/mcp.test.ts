import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { toolName } from '../src/hooks/dispatch.ts'
import { fallback } from '../src/core/prompts.ts'

test(
  'production stdio + CLI: ZCode resource, app-only tools, scoped session, progress, fallback and one-shot binding',
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'advisor mcp-'))
    const env = {
      USERPROFILE: root,
      HOME: root,
      PATH: process.env.PATH!,
      SystemRoot: process.env.SystemRoot ?? '',
      ZCODE_PLUGIN_DATA: join(root, 'data'),
      ZCODE_PLUGIN_ROOT: resolve('.'),
    }
    const client = new Client({ name: 'fixture', version: '1' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--disable-warning=ExperimentalWarning', resolve('dist/server.mjs')],
      env,
      stderr: 'pipe',
    })
    t.after(async () => {
      await client.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 6 })
    })
    await client.connect(transport)
    const { tools } = await client.listTools()
    assert.deepEqual(
      tools.filter((t) => (t._meta?.ui as any)?.visibility?.[0] !== 'app').map((t) => t.name),
      ['advisor'],
    )
    assert.ok(tools.length >= 7)
    assert.deepEqual(tools[0].inputSchema.required ?? [], [])
    const { resources } = await client.listResources()
    const uri = resources[0].uri
    const { contents } = await client.readResource({ uri })
    assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.ok('text' in contents[0])
    assert.match(contents[0].text, /id="app"/)
    assert.ok(!String(contents[0].text).includes('console.debug('))
    const meta = { session_id: 's-a' }
    const app = async (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: `advisor_${name}`, arguments: args, _meta: meta })
    const state = await app('state')
    assert.equal((state.structuredContent as any).selection.mode, 'off')
    const snapshot = (state.structuredContent as any).snapshot
    assert.ok(snapshot.startsWith('advisor://snapshot/'))
    const read = await client.readResource({ uri: snapshot })
    assert.ok('text' in read.contents[0] && JSON.parse(read.contents[0].text).selection.mode === 'off')
    await assert.rejects(client.readResource({ uri: 'advisor://snapshot/s-a' }))
    const bad = await client.callTool({ name: 'advisor_state', arguments: { session_id: 's-a' } })
    assert.equal(bad.isError, true)
    const provider = {
      id: 'test',
      name: 'Test',
      protocol: 'chat',
      baseURL: 'https://example.org/v1',
      models: [{ id: 'advisor-model', contextWindow: 32000, efforts: [], supportsImages: false }],
    }
    assert.ok(!(await app('save', { provider })).isError)
    function hook(event: string, fields: Record<string, unknown> = {}) {
      const result = spawnSync(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', resolve('dist/hook.mjs')],
        {
          encoding: 'utf8',
          env: { ...env, ZCODE_SESSION_ID: 's-a' },
          input:
            JSON.stringify({ hook_event_name: event, session_id: 's-a', cwd: process.cwd(), ...fields }) +
            '\n',
          timeout: 5000,
        },
      )
      assert.equal(result.status, 0)
      return JSON.parse(result.stdout)
    }
    assert.deepEqual(hook('SessionStart'), {})
    assert.ok(!(await app('select', { provider: 'test', model: 'advisor-model', mode: 'hybrid' })).isError)
    const submitted = hook('UserPromptSubmit', { prompt: 'Review the change.' })
    assert.match(submitted.hookSpecificOutput.additionalContext, /^<advisor>/)
    assert.deepEqual(hook('UserPromptSubmit', { prompt: 'Continue.' }), {})
    const body = readFileSync('commands/advisor.md', 'utf8')
      .split('---')[2]
      .trim()
      .replace('$ARGUMENTS', 'steps 3')
    assert.match(
      hook('UserPromptSubmit', {
        prompt: `Run custom command /advisor.\nCommand source: user/plugin.\n\n${body}`,
      }).hookSpecificOutput.additionalContext,
      /"reviewEverySteps":3/,
    )
    const args = hook('PreToolUse', { tool_name: toolName, tool_use_id: 'unique', tool_input: {} })
      .hookSpecificOutput.updatedInput
    assert.deepEqual(args, { _session_id: 's-a' })
    let progress = 0
    const call = async (id: string) =>
      client.callTool(
        { name: 'advisor', arguments: args, _meta: { 'com.zcode/request-context': { session_id: id } } },
        undefined,
        { onprogress: () => progress++ },
      )
    await call('s-b')
    assert.equal(progress, 0)
    const result = await call('s-a')
    assert.equal((result.content as any)[0].text, fallback('model_unavailable'))
    assert.equal(progress, 1)
    await call('s-a')
    assert.equal(progress, 1)
    const view = (await app('state')).structuredContent
    assert.ok(view && typeof view === 'object' && 'history' in view && Array.isArray(view.history))
    assert.equal(view.history.length, 1)
  },
)
