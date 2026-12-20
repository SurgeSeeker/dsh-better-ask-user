/** Real installed Node PTC worker: ask-user's local fallback keeps waiting questions alive. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mountPtcExemption } from '../lib/ptc.js'

const hostRoot = process.env.DSH_PACKAGE_ROOT

test('local PTC fallback outlasts the program budget in a real worker', { skip: !hostRoot, timeout: 45000 }, async t => {
  const requireHost = createRequire(resolve(hostRoot, 'package.json'))
  const load = name => import(pathToFileURL(requireHost.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: LocalFileSystem } = await load('@deepseek-ai/dsh-fs-local')
  const { default: LocalSubprocessRuntime } = await load('@deepseek-ai/dsh-subprocess-local')
  const { NodePtcRuntime } = await load('@deepseek-ai/dsh-ptc-runtime-node')

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  new LocalFileSystem(ctx, LocalFileSystem.Config({ cwd: process.cwd() }))
  new LocalSubprocessRuntime(ctx)
  const runtime = new NodePtcRuntime(ctx, NodePtcRuntime.Config({ executionMode: 'per-call' }))
  mountPtcExemption(ctx)
  await new Promise(resolve => setImmediate(resolve))

  const start = Date.now()
  const result = await runtime.run({
    program: 'return await tools.ask_user_question({})',
    stateOwner: {},
    bindings: [{
      global: 'tools',
      functions: {
        ask_user_question: async () => {
          await delay(650)
          return { answers: [{ id: 'q', selected: ['A'] }] }
        },
      },
    }],
    cwd: process.cwd(),
    timeoutMs: 300,
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: process.cwd() },
  })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.value, { answers: [{ id: 'q', selected: ['A'] }] })
  assert.ok(Date.now() - start >= 600)
})
