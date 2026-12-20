import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import * as betterPtc from 'dsh-better-ptc'
import { mountPtcExemption } from '../lib/ptc.js'

const delay = ms => new Promise(resolve => { setTimeout(resolve, ms) })

function fakeRuntimeClass() {
  class FakeRuntime extends Service {
    constructor(ctx) { super(ctx, 'ptcRuntime') }
    get timeout() { return { defaultMs: 100, maxMs: 1000 } }
    async run(spec) {
      if (spec.timeoutMs !== null) {
        return { output: [], error: { kind: 'timeout', message: 'runtime timeout was not paused' } }
      }
      const binding = spec.bindings[0].functions[spec.program]
      const aborted = new Promise((_, reject) => {
        if (spec.signal.aborted) reject(new Error('aborted'))
        else spec.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      try {
        const value = await Promise.race([binding({}, spec.signal), aborted])
        return { output: [], value }
      } catch (error) {
        return { output: [], error: { kind: 'abort', message: error instanceof Error ? error.message : String(error) } }
      }
    }
  }
  return FakeRuntime
}

test('local PTC fallback pauses ask_user_question and keeps ordinary bindings bounded', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const FakeRuntime = fakeRuntimeClass()
  await ctx.plugin(FakeRuntime)
  const runtime = ctx.ptcRuntime
  const proto = Object.getPrototypeOf(runtime)
  const original = proto.run
  const fiber = ctx.plugin({ apply(inner) { mountPtcExemption(inner) } })
  await fiber
  await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(proto.run, original, 'fallback should patch the runtime run')

  const spec = (program, timeoutMs) => ({
    program,
    timeoutMs,
    signal: new AbortController().signal,
    bindings: [{
      global: 'tools',
      functions: {
        ask_user_question: async (_args, signal) => {
          assert.ok(signal instanceof AbortSignal)
          await delay(120)
          return { answers: [{ id: 'q', selected: ['A'] }] }
        },
        hold: async () => {
          await delay(120)
          return 'late'
        },
      },
    }],
  })
  const start = Date.now()
  const paused = await runtime.run(spec('ask_user_question', 40))
  assert.equal(paused.error, undefined)
  assert.deepEqual(paused.value, { answers: [{ id: 'q', selected: ['A'] }] })
  assert.ok(Date.now() - start >= 100)

  const ordinary = await runtime.run(spec('hold', 40))
  assert.equal(ordinary.error?.kind, 'timeout')
  assert.match(ordinary.error?.message, /execution deadline reached \(40ms\)/)

  await fiber.dispose()
  assert.equal(proto.run, original, 'unload restores the original runtime run')
})

test('local fallback deactivates cleanly when dsh-better-ptc mounts later', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const FakeRuntime = fakeRuntimeClass()
  await ctx.plugin(FakeRuntime)
  await ctx.plugin({ apply(inner) { mountPtcExemption(inner) } })
  await new Promise(resolve => setImmediate(resolve))
  const runtime = ctx.ptcRuntime
  assert.equal(Object.getPrototypeOf(runtime).run.name, 'betterAskPtcRun')

  await ctx.plugin(betterPtc)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(ctx.get('betterPtc') !== undefined)
  const ask = await runtime.run({
    program: 'ask_user_question',
    timeoutMs: 40,
    signal: new AbortController().signal,
    bindings: [{
      global: 'tools',
      functions: { ask_user_question: async () => { await delay(120); return 'ask-ok' } },
    }],
  })
  assert.equal(ask.error, undefined)
  assert.equal(ask.value, 'ask-ok')

  const plan = await runtime.run({
    program: 'exit_plan_mode',
    timeoutMs: 40,
    signal: new AbortController().signal,
    bindings: [{
      global: 'tools',
      functions: { exit_plan_mode: async () => { await delay(120); return { approved: true } } },
    }],
  })
  assert.equal(plan.error, undefined)
  assert.deepEqual(plan.value, { approved: true })
})
