/** Exercise the public client apply/request/projection boundary, not a duplicate card registry. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const compiled = await build({
  entryPoints: [new URL('../src/client/index.ts', import.meta.url).pathname],
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-store'],
  plugins: [{ name: 'host-css-boundary', setup(builder) {
    builder.onLoad({ filter: /\.module\.css$/ }, () => ({ contents: 'export default {}', loader: 'js' }))
  } }],
})
const require = createRequire(import.meta.url)
const module = { exports: {} }
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(id => {
  if (id === '@deepseek-ai/dsh-client-store') return { defineStore: () => ({}) }
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
  return require(id)
}, module, module.exports)
const { apply } = module.exports

const sessionId = 'session'
const callId = 'ordinary-call'
const questions = [{ id: 'q', question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }]
const NEXT = Symbol('next')

function harness(projectionFirst, options = {}) {
  const cardCallId = options.callId ?? callId
  const owner = options.owner ?? {}
  const requestAgent = options.agent
  const disposers = []
  const seats = new Map()
  const questionSubscribers = new Set()
  let projected = { active: projectionFirst ? [{ callId: cardCallId, questions, state: 'continued' }] : [], settled: [] }
  let listener
  let closeClaim
  let claimClosed = false
  let delivery = new AbortController()
  let nextCalls = 0
  const rpcAnswers = []
  const questionsFace = {
    getSnapshot: () => projected,
    subscribe(fn) { questionSubscribers.add(fn); return () => questionSubscribers.delete(fn) },
  }
  const inboxFace = { getSnapshot: () => undefined, subscribe: () => () => {} }
  const ctx = {
    effect(start) {
      const stop = start()
      disposers.push(stop)
      return stop
    },
    locale: { register: () => () => {} },
    slots: { inject: () => () => {}, register: () => () => {} },
    uiConversation: { events: { register() {} } },
    reflect: { provide: () => () => {} },
    uiSession: { registerPendingInteraction: () => pending => {
      seats.set(pending.key, pending)
      return () => seats.delete(pending.key)
    } },
    sessions: {
      scopeOf: options.scopeOf ?? (() => sessionId),
      list: { getSnapshot: () => ({ byId: { [sessionId]: { id: sessionId } } }), subscribe: () => () => {} },
      binding: () => ({ session: { projections: { faceOf: name => name === 'userQuestions' ? questionsFace : inboxFace } } }),
    },
    remote: {
      $on(name, handler) { assert.equal(name, 'user-questions/request'); listener = handler },
      userQuestions: {
        answer: async (agent, call, answer) => {
          assert.equal(agent, sessionId)
          assert.equal(call, cardCallId)
          rpcAnswers.push(answer)
          return { ok: true, value: true }
        },
        attachWait(agent, call, signal) {
          assert.equal(agent, sessionId)
          assert.equal(call, cardCallId)
          if (options.attachError === true) throw new Error('attach failed')
          const end = Promise.withResolvers()
          let finished = false
          closeClaim = () => {
            if (finished) return
            finished = true
            claimClosed = true
            end.resolve({ done: true })
          }
          signal.addEventListener('abort', closeClaim, { once: true })
          let opened = false
          return {
            [Symbol.asyncIterator]() { return this },
            next() {
              if (opened) return end.promise
              opened = true
              if (options.openError === true) return Promise.reject(new Error('claim stream failed'))
              return Promise.resolve({ done: false, value: { remainingMs: options.remainingMs ?? 5000 } })
            },
            dispose: closeClaim,
          }
        },
      },
    },
  }
  apply(ctx)
  const notify = () => { for (const fn of questionSubscribers) fn() }
  return {
    pending: () => [...seats.values()][0],
    get claimClosed() { return claimClosed },
    get nextCalls() { return nextCalls },
    get rpcAnswers() { return rpcAnswers },
    request(better) {
      delivery = new AbortController()
      claimClosed = false
      nextCalls = 0
      closeClaim = undefined
      return listener.call(owner, {
        questions,
        wait: { callId: cardCallId, timed: true },
        ...(requestAgent === undefined ? {} : { agent: requestAgent }),
        better,
        signal: delivery.signal,
      }, () => {
        nextCalls += 1
        return Promise.resolve(NEXT)
      })
    },
    cancelDelivery() { delivery.abort(new Error('host cancelled the remote event')) },
    endWait() { closeClaim?.() },
    project() {
      projected = { active: [{ callId: cardCallId, questions, state: 'continued' }], settled: [] }
      notify()
    },
    settle(answers) {
      projected = { active: [], settled: [{ callId: cardCallId, answers }] }
      notify()
    },
    async close() {
      closeClaim?.()
      for (const dispose of disposers.reverse()) await dispose?.()
    },
  }
}

for (const mode of ['native', 'default']) {
  test('request-first preserves ordinary ' + mode + ' timing config and leaves timeout to the Host', async () => {
    const h = harness(false)
    const answer = { answers: [{ id: 'q', selected: ['B'] }], autoSelected: true }
    const result = h.request({ waitMs: 9000, timeoutMode: mode, defaultAnswer: answer })
    let settled = false
    const observed = result.then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
    try {
      await Promise.resolve()
      const pending = h.pending()
      assert.ok(pending)
      assert.equal(pending.snapshot().state, 'open')
      assert.equal(pending.snapshot().waitMs, 9000)
      assert.equal(pending.snapshot().timeoutMode, mode)
      pending.bump()
      assert.ok(pending.snapshot().countdown.remainingMs > 8500, 'input extension uses request policy')
      pending.timeout()
      assert.equal(h.claimClosed, true, 'timeout releases the client claim for the Host to decide')
      await Promise.resolve()
      assert.equal(settled, false, 'the client must not settle the shared waterfall on its own timeout')
      assert.equal(pending.snapshot().waitState, 'waiting', 'the card stays held while the Host decides')
      h.cancelDelivery()
      const outcome = await observed
      assert.equal(outcome.error?.code, 'ASK_ABORTED')
    } finally { await h.close() }
  })
}

test('a continued projection detaches the live waterfall and answers through the Remote path', async () => {
  const h = harness(false)
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    const pending = h.pending()
    assert.ok(pending)
    assert.equal(pending.snapshot().channel, 'waterfall')
    h.project()
    assert.equal(pending.snapshot().state, 'continued')
    assert.equal(pending.snapshot().channel, 'rpc')
    assert.equal(await result, NEXT)
    assert.equal(h.nextCalls, 1)
    assert.equal(h.claimClosed, true)
    assert.equal(pending.hasWaterfall(), false)
    const answer = { answers: [{ id: 'q', selected: ['A'] }] }
    await pending.answer(answer)
    assert.deepEqual(h.rpcAnswers, [answer])
  } finally { await h.close() }
})

test('a continued projection created before the request keeps the Remote path authoritative', async () => {
  const h = harness(true)
  try {
    const pending = h.pending()
    assert.ok(pending)
    assert.equal(pending.snapshot().state, 'continued')
    assert.equal(pending.snapshot().channel, 'rpc')
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    assert.equal(await result, NEXT)
    assert.equal(h.nextCalls, 1)
    assert.equal(h.claimClosed, true)
    assert.equal(pending.hasWaterfall(), false)
    const answer = { answers: [{ id: 'q', selected: ['B'] }] }
    await pending.answer(answer)
    assert.deepEqual(h.rpcAnswers, [answer])
  } finally { await h.close() }
})

test('a settled projection removes a live card even while the local request is unwinding', async () => {
  const h = harness(false)
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    assert.ok(h.pending())
    h.settle([{ id: 'q', selected: ['B'] }])
    assert.equal(h.pending(), undefined)
    assert.equal(await result, NEXT)
    assert.equal(h.nextCalls, 1)
    assert.equal(h.claimClosed, true)
  } finally { await h.close() }
})

for (const [name, failure] of [['attachWait throws', { attachError: true }], ['opening frame fails', { openError: true }]]) {
  test('a local claim failure (' + name + ') delegates instead of rejecting the shared question', async () => {
    const h = harness(false, failure)
    try {
      const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
      assert.equal(await result, NEXT)
      assert.equal(h.nextCalls, 1)
      assert.equal(h.pending(), undefined)
    } finally { await h.close() }
  })
}

test('a Host-ended foreground wait delegates the stale waterfall instead of rejecting it', async () => {
  const h = harness(false)
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    h.endWait()
    assert.equal(await result, NEXT)
    assert.equal(h.nextCalls, 1)
  } finally { await h.close() }
})

for (const mode of ['native', 'default']) {
  test('a timed-out Client releases its claim while a sibling ' + mode + ' question stays open', async () => {
    const holder = harness(false, { callId: 'shared' })
    const sleeper = harness(false, { callId: 'shared' })
    try {
      const heldResult = holder.request({ waitMs: 5000, timeoutMode: mode })
      await Promise.resolve()
      const heldCard = holder.pending()
      const otherResult = sleeper.request({ waitMs: 5000, timeoutMode: mode })
      await Promise.resolve()
      const otherCard = sleeper.pending()
      heldCard.takeTime()
      otherCard.timeout()
      assert.equal(sleeper.claimClosed, true, 'the expiring Client releases only its own claim')
      assert.equal(holder.claimClosed, false, 'the taking-time Client still holds the wait')
      assert.equal(otherCard.snapshot().waitState, 'waiting', 'the timed-out card stays answerable while the Host waits')
      let otherSettled = false
      const otherOutcome = otherResult.then(value => { otherSettled = true; return { value } }, error => { otherSettled = true; return { error } })
      await Promise.resolve()
      assert.equal(otherSettled, false, 'a sibling timeout must not settle the shared waterfall')
      await heldCard.answer({ answers: [{ id: 'q', selected: ['A'] }] })
      assert.deepEqual(await heldResult, { answers: [{ id: 'q', selected: ['A'] }] })
      sleeper.cancelDelivery()
      const outcome = await otherOutcome
      assert.equal(outcome.error?.code, 'ASK_ABORTED')
    } finally { await holder.close(); await sleeper.close() }
  })
}
test('a PTC nested call id keeps its exact identity and answers the live wait', async () => {
  const h = harness(false, { callId: 'call:ptc:1' })
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    const pending = h.pending()
    assert.ok(pending)
    assert.equal(pending.callId, 'call:ptc:1')
    assert.match(pending.key, /:ptc:1$/)
    await pending.answer({ answers: [{ id: 'q', selected: ['A'] }] })
    assert.deepEqual(await result, { answers: [{ id: 'q', selected: ['A'] }] })
  } finally { await h.close() }
})

test('request completion reconciles the card against the projection', async () => {
  const h = harness(false, { callId: 'call:ptc:3' })
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    const pending = h.pending()
    assert.ok(pending)
    await pending.answer({ answers: [{ id: 'q', selected: ['B'] }] })
    assert.deepEqual(await result, { answers: [{ id: 'q', selected: ['B'] }] })
    assert.equal(h.pending(), undefined, 'no projection row remains after the request settles')
  } finally { await h.close() }
})

test('an unscoped event owner falls back to the request agent identity', async () => {
  const agent = {}
  const h = harness(false, {
    owner: {},
    agent,
    scopeOf: ctx => ctx === agent ? sessionId : undefined,
  })
  try {
    const result = h.request({ waitMs: 5000, timeoutMode: 'native' })
    await Promise.resolve()
    const pending = h.pending()
    assert.ok(pending, 'the request agent identity must recover the Session')
    await pending.answer({ answers: [{ id: 'q', selected: ['B'] }] })
    assert.deepEqual(await result, { answers: [{ id: 'q', selected: ['B'] }] })
  } finally { await h.close() }
})

test('a continued PTC projection creates the card without a forwarded request', async () => {
  const h = harness(true, { callId: 'call:ptc:2' })
  try {
    const pending = h.pending()
    assert.ok(pending)
    assert.equal(pending.callId, 'call:ptc:2')
    assert.equal(pending.getSnapshot().state, 'continued')
    assert.equal(pending.getSnapshot().channel, 'rpc')
  } finally { await h.close() }
})
