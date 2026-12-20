/**
 * Web question plugin, browser half: QuestionComposer registered as a
 * selector-routed entry of the conversation-declared composer chain, plus the
 * `question` dictionaries. The selector narrows the owner's currency to the
 * question carrier (matched prop), and the whole behavior surface rides the
 * carrier (domain encoding in contract/slots.ts PendingQuestion); copy rides
 * the standard locale seat. Export discipline: packages/client/AGENTS.md.
 *
 * One entry, two presentations: the composer renders a request with a
 * `plan-review` intent as the plan decision card and every other request as
 * the generic question flow. Both use the same carrier and composer seat.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PendingInteractionPublisher } from '@deepseek-ai/dsh-client-ui-session/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TypertClientEventListener } from '@deepseek-ai/dsh-typert-protocol'
import type { AskUserQuestionItem, PendingUserQuestion, UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { UserQuestionPanels, UserQuestionRecord } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createWaterfallRequest, PendingQuestion, type BetterAskConfig, type QuestionRpcChannel } from './contract/slots.ts'
import { createQuestionDraftStore } from './draft-store.ts'
import { AskHistoryRow } from './AskHistoryRow.tsx'
import { QuestionComposer } from './QuestionComposer.tsx'
import { questionReplyDefinition } from './question-reply.ts'
import { QuestionReplyView } from './QuestionReplyView.tsx'
import { en, zh, type QuestionKey } from './locales.ts'
import { SettingsEntry } from './settings.tsx'
import { type SettingsKey, settingsEn, settingsZh } from './settings-locales.ts'

// PendingQuestion is re-exported as the runtime class below; repeating it in
// this type-only list collides as a duplicate identifier (TS2300).
export type {
  PlanReview, QuestionAnswer, QuestionComposerProps, QuestionWait,
} from './contract/slots.ts'
export type { QuestionKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The question composer's copy. */
    question: QuestionKey
    /** The Plugins-page row configuration copy. */
    'better-ask-user-settings': SettingsKey
  }

  interface SlotMap {
    /**
     * A bundle row's configuration page, owned by the Plugins page. The host
     * package declares this slot with its own owner-props share; this package
     * does not compile against that package, so the local declaration carries
     * only the axes the lookup and the (cast) registration are checked against.
     */
    'plugins.row.config': { kind: 'keyed'; scope: 'root' }
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'question'

type QuestionListener = TypertClientEventListener<'user-questions/request'>
type ClientQuestionRequest = Parameters<QuestionListener>[0]
type ClientQuestionNext = Parameters<QuestionListener>[1]
type ClientQuestionAnswer = Awaited<ReturnType<QuestionListener>>

/** Required services: Agent scopes, Remote Events, Session UI, Slot registry, conversation nodes, and copy. */
export const inject = ['sessions', 'remote', 'remote.userQuestions', 'uiSession', 'slots', 'locale', 'uiConversation']

/** One card and the composer seat it moves in and out of. */
interface QuestionCard {
  readonly pending: PendingQuestion
  /** Withdraw the panel from the composer seat; the request and its countdown stand. */
  readonly hide: () => void
  /** Publish the panel last, so it wins the seat against any other pending question. */
  readonly reveal: () => void
  /** Drop the card for good: the projection no longer lists its call. */
  readonly remove: () => void
  /** Track forwarded requests through claim opening and waterfall settlement. */
  readonly trackRequest: (completion: Promise<void>) => () => void
  /** Whether the forwarded request is still opening or waiting for settlement. */
  readonly hasRequest: () => boolean
}

/**
 * Cards published to the Session pending-interaction registry, keyed by
 * `PendingQuestion.key`. A tool-call-keyed card is shared by the forwarded
 * waterfall and the Session projection.
 *
 * A card outlives its seat. Closing the panel only unpublishes it, which keeps
 * the request answerable from its tool call row, so this registry — not the
 * pending-interaction registry — decides when a request is over.
 */
class QuestionCards {
  readonly #cards = new Map<string, QuestionCard>()
  readonly #presenceSources = new Map<string, HostObservable<boolean>>()
  readonly #presenceListeners = new Set<() => void>()
  #refresh: (() => void) | undefined

  constructor(private readonly publish: PendingInteractionPublisher<PendingQuestion>) {}

  /** Bind the projection reconcile callback so request completion can prune stale cards. */
  setRefresh(refresh: (() => void) | undefined): void {
    this.#refresh = refresh
  }

  /** Re-run projection reconcile after a request stops tracking its card. */
  refresh(): void {
    this.#refresh?.()
  }

  byCallId(sessionId: SessionId, callId: string): QuestionCard | undefined {
    return this.#cards.get(PendingQuestion.keyOf(sessionId, callId))
  }

  /** Observable state for one card while the registry owns it. */
  source(key: string): PendingQuestion | undefined {
    return this.#cards.get(key)?.pending
  }

  /**
   * Observable existence of one tool call's card. The transcript row offers
   * reopening only while the registry still holds that card; a removed card
   * flips the snapshot so the stale affordance disappears with it.
   * @param sessionId - owning Session.
   * @param callId - tool call identity as the transcript row spells it.
   * @returns a stable source that notifies when the card is added or removed.
   */
  presence(sessionId: SessionId, callId: string): HostObservable<boolean> {
    const key = PendingQuestion.keyOf(sessionId, callId)
    let source = this.#presenceSources.get(key)
    if (source === undefined) {
      source = {
        getSnapshot: () => this.#cards.has(key),
        subscribe: (listener) => {
          this.#presenceListeners.add(listener)
          return () => { this.#presenceListeners.delete(listener) }
        },
      }
      this.#presenceSources.set(key, source)
    }
    return source
  }

  #publishPresence(): void {
    for (const listener of [...this.#presenceListeners]) listener()
  }

  values(): readonly QuestionCard[] {
    return [...this.#cards.values()]
  }

  /** Keys of every card registered for one Session. */
  keysFor(sessionId: SessionId): readonly string[] {
    return this.values().filter(card => card.pending.sessionId === sessionId).map(card => card.pending.key)
  }

  /**
   * Return the card of a tool call, creating and publishing it when absent.
   * A request without a call id always gets a fresh card.
   */
  ensure(
    sessionId: SessionId,
    questions: readonly AskUserQuestionItem[],
    callId: ToolCallId | undefined,
    settings?: BetterAskConfig,
  ): QuestionCard {
    if (callId !== undefined) {
      const existing = this.byCallId(sessionId, callId)
      if (existing !== undefined) {
        if (settings !== undefined) existing.pending.configure(settings)
        return existing
      }
    }
    return this.#create(new PendingQuestion(sessionId, questions, callId, () => this.keysFor(sessionId), undefined, settings))
  }

  /** Publish one carrier into the composer seat and register the card that owns it. */
  #create(pending: PendingQuestion): QuestionCard {
    const requests = new Set<Promise<void>>()
    const delegate = async (): Promise<void> => {
      pending.delegate()
      await Promise.all(requests)
    }
    // Republishing is how a revealed card reaches the seat: the registry keeps
    // the last entry of equal precedence, and it rejects a duplicate key.
    let unpublish: (() => void) | undefined = this.publish(pending, delegate)
    const card: QuestionCard = {
      pending,
      hide: () => {
        unpublish?.()
        unpublish = undefined
      },
      reveal: () => {
        unpublish?.()
        unpublish = this.publish(pending, delegate)
      },
      remove: () => {
        /* v8 ignore next -- a card leaves the registry once; no caller holds a card the registry already replaced. */
        if (this.#cards.get(pending.key) !== card) return
        this.#cards.delete(pending.key)
        this.#publishPresence()
        pending.close()
        unpublish?.()
        unpublish = undefined
      },
      trackRequest: (completion) => {
        requests.add(completion)
        return () => { requests.delete(completion) }
      },
      hasRequest: () => requests.size > 0,
    }
    // A review card has no request left to park: closing it drops the card, and
    // the tool call row builds another one from the same transcript record.
    pending.attachSeat({ hide: pending.review === undefined ? card.hide : card.remove })
    this.#cards.set(pending.key, card)
    this.#publishPresence()
    return card
  }

  /**
   * Show the panel of one answerable tool call.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose panel to show, as its
   * transcript row spells it.
   * @returns whether a card for that call is still answerable.
   */
  reveal(sessionId: SessionId, callId: string): boolean {
    const card = this.byCallId(sessionId, callId)
    if (card === undefined) return false
    card.reveal()
    return true
  }

  /**
   * Show one settled tool call's recorded answers as a read-only card. A call
   * that somehow still holds a card is shown as it stands, so a live request is
   * never replaced by a stale copy of itself.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose record to show, as its
   * transcript row spells it.
   * @param record - the call's questions and recorded answers.
   * @returns true; a record always produces a card.
   */
  review(sessionId: SessionId, callId: string, record: UserQuestionRecord): boolean {
    const card = this.byCallId(sessionId, callId) ?? this.#create(new PendingQuestion(
      sessionId,
      record.questions,
      brandString<ToolCallId>(callId),
      () => this.keysFor(sessionId),
      record.answers,
    ))
    card.reveal()
    return true
  }

  /**
   * Hand every live waterfall back at plugin teardown. The pending-interaction
   * registry only drains what it currently holds, and a hidden card is not in
   * it, so its Host request would wait for its own abort instead.
   */
  dispose(): void {
    for (const card of this.values()) {
      card.pending.delegate()
      card.remove()
    }
  }
}

/** Present one forwarded request through its card until the waterfall settles. */
async function answerQuestion(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientQuestionRequest,
  next: ClientQuestionNext,
  cards: QuestionCards,
): Promise<ClientQuestionAnswer> {
  const sessionId = ctx.sessions.scopeOf(owner)
    ?? (request.agent === undefined ? undefined : ctx.sessions.scopeOf(request.agent as unknown as ClientContext))
  if (sessionId === undefined) {
    ctx.logger?.warn?.(`Better Ask User: could not resolve the Session for ${request.wait?.callId ?? 'a question without a call id'}; the question card cannot be created`)
    return next()
  }
  const callId = request.wait?.callId
  const better = (request as { better?: BetterAskConfig }).better
  const card = cards.ensure(sessionId, request.questions, callId, better)
  const claimLifetime = new AbortController()
  const deliverySignal = request.signal === undefined ? claimLifetime.signal
    : AbortSignal.any([claimLifetime.signal, request.signal])
  const claimRelease = new AbortController()
  const claimSignal = AbortSignal.any([deliverySignal, claimRelease.signal])
  let claim: ReturnType<typeof ctx.remote.userQuestions.attachWait> | undefined
  let claimFailed = false
  let claimEnded: Promise<never> | undefined
  let delegateRequest: (() => void) | undefined
  let releasedForTimeout = false
  let hostEnded = false
  const releaseClaim = request.wait?.timed === true && callId !== undefined
    ? ctx.effect(() => {
      try {
        claim = ctx.remote.userQuestions.attachWait(sessionId, callId, claimSignal)
      } catch {
        // A local claim failure must not turn into a rejection that settles
        // the shared waterfall; leave this request to the Host and other clients.
        claimFailed = true
      }
      return async () => {
        delegateRequest?.()
        claimLifetime.abort()
        claim?.dispose()
        if (claimEnded !== undefined && !releasedForTimeout) await Promise.allSettled([claimEnded])
      }
    }, 'ui-user-questions: foreground claim')
    : undefined
  const completed = Promise.withResolvers<void>()
  const finishRequest = card.trackRequest(completed.promise)
  try {
    if (claimFailed) {
      ctx.logger?.warn?.(`Better Ask User: could not attach the foreground wait for ${callId ?? 'a question'}; leaving the question to the Host and other windows`)
      return await next()
    }
    const iterator = claim?.[Symbol.asyncIterator]()
    let opening
    if (iterator !== undefined) {
      try {
        opening = await iterator.next()
      } catch {
        ctx.logger?.warn?.(`Better Ask User: could not open the foreground wait for ${callId ?? 'a question'}; leaving the question to the Host and other windows`)
        return await next()
      }
    }
    if (opening?.done === true) return await next()
    const waterfall = createWaterfallRequest(
      opening === undefined ? undefined : Date.now() + opening.value.remainingMs,
      deliverySignal,
      (channel) => { card.pending.detachWaterfall(channel) },
    )
    // Cancellation may win between the first claim frame and this continuation.
    // The request has already settled, so its channel must never reach the card.
    if (deliverySignal.aborted) return await waterfall.result
    delegateRequest = () => { waterfall.channel.delegate() }
    card.pending.attachWaterfall(waterfall.channel)
    if (claim !== undefined) {
      card.pending.attachWaitRelease(() => {
        if (releasedForTimeout) return false
        releasedForTimeout = true
        claimRelease.abort(new Error('better-ask-user: foreground timeout released the claim'))
        claim?.dispose()
        return true
      })
    }
    if (iterator !== undefined) {
      claimEnded = (async () => {
        try {
          await iterator.next()
        } catch {
          // A broken claim stream is a local delivery failure, never a reason
          // to reject the shared question.
        }
        if (releasedForTimeout) {
          // The local timeout released this claim; the Host decides from the
          // remaining claims and later cancels this delivery when it settles.
          return await new Promise<never>(() => {})
        }
        // The Host ended the foreground wait (answered elsewhere, timed out, or
        // cancelled): decline the stale waterfall and let projection drive state.
        hostEnded = true
        waterfall.channel.delegate()
        throw new Error('the foreground question wait ended')
      })()
    }
    try {
      return await (claimEnded === undefined ? waterfall.result : Promise.race([waterfall.result, claimEnded]))
    } catch (error) {
      if (waterfall.isDelegation(error) || hostEnded) {
        await releaseClaim?.()
        return await next()
      }
      throw error
    }
  } finally {
    card.pending.attachWaitRelease(undefined)
    if (releaseClaim === undefined) claimLifetime.abort()
    else if (claimEnded === undefined || releasedForTimeout) await releaseClaim()
    else {
      // The Host closes the claim after accepting the waterfall outcome.
      // A local return precedes transmission and cannot release that claim.
      void Promise.allSettled([claimEnded]).then(() => { void releaseClaim() })
    }
    // A blocking request without a call id is not in the projection; its card ends with its waterfall.
    if (callId === undefined) card.remove()
    completed.resolve()
    finishRequest()
    cards.refresh()
  }
}

/**
 * Mirror answerable calls onto cards. A submitted reply in the durable Inbox
 * removes the editable card until the reply is admitted or discarded.
 */
function publishContinuedQuestions(ctx: ClientContext, cards: QuestionCards): () => void {
  const sessions = ctx.sessions
  const stopProjections = new Map<SessionId, () => void>()

  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  const rpcFor = (sessionId: SessionId, callId: ToolCallId): QuestionRpcChannel => ({
    answer: async answer => unwrap(await ctx.remote.userQuestions.answer(sessionId, callId, answer)),
  })

  const reconcile = (): void => {
    const snapshot = sessions.list.getSnapshot()
    const bound = new Map(Object.values(snapshot.byId).flatMap((summary) => {
      const binding = sessions.binding(summary.id)
      return binding === undefined ? [] : [[summary.id, binding] as const]
    }))
    for (const [sessionId, stop] of stopProjections) {
      if (bound.has(sessionId)) continue
      stop()
      stopProjections.delete(sessionId)
    }
    for (const [sessionId, binding] of bound) {
      if (stopProjections.has(sessionId)) continue
      const stopQuestions = binding.session.projections.faceOf('userQuestions').subscribe(reconcile)
      const stopInbox = binding.session.projections.faceOf('inbox').subscribe(reconcile)
      stopProjections.set(sessionId, () => { stopQuestions(); stopInbox() })
    }
    const rows = new Map<string, { sessionId: SessionId; row: PendingUserQuestion }>()
    const settledKeys = new Set<string>()
    for (const [sessionId, binding] of bound) {
      const projected = binding.session.projections.faceOf('userQuestions').getSnapshot() as
        UserQuestionProjectionView | undefined
      for (const row of projected?.settled ?? []) settledKeys.add(PendingQuestion.keyOf(sessionId, row.callId))
      const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxWireState | undefined
      const queued = new Set<string>()
      for (const message of [...(inbox?.['next-step'] ?? []), ...(inbox?.['next-turn'] ?? [])]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const source = message.source
        if (typeof source !== 'object' || source === null || Array.isArray(source)) continue
        if (source.kind === 'user-question-reply' && typeof source.callId === 'string') queued.add(source.callId)
      }
      for (const row of projected?.active ?? []) {
        if (row.state === 'continued' && queued.has(row.callId)) continue
        rows.set(PendingQuestion.keyOf(sessionId, row.callId), { sessionId, row })
      }
    }
    for (const { sessionId, row } of rows.values()) {
      if (row.state === 'continued') {
        const card = cards.ensure(sessionId, row.questions, row.callId)
        card.pending.attachRpc(rpcFor(sessionId, row.callId))
        card.pending.setState('continued')
        continue
      }
      cards.byCallId(sessionId, row.callId)?.pending.setState('open')
    }
    for (const card of cards.values()) {
      // A review card's call already settled, so the projection no longer lists it as answerable.
      if (card.pending.callId === undefined || card.pending.review !== undefined) continue
      const key = card.pending.key
      const live = card.hasRequest() || card.pending.hasWaterfall()
      // The projection is authoritative: a settled call never keeps a live card,
      // even while this client's request is still unwinding.
      if (settledKeys.has(key)) {
        card.remove()
        continue
      }
      const row = rows.get(key)
      if (row !== undefined) {
        // Continued rows are backed by the Remote answer path; open rows are
        // only answerable while this client actually holds a live waterfall.
        if (row.row.state === 'continued' || live) continue
        card.remove()
        continue
      }
      if (live) continue
      card.remove()
    }
  }

  cards.setRefresh(reconcile)
  reconcile()
  const stopList = sessions.list.subscribe(reconcile)
  return () => {
    cards.setRefresh(undefined)
    stopList()
    for (const stop of stopProjections.values()) stop()
    stopProjections.clear()
  }
}

/**
 * Client plugin body: register the `question` dictionaries, the question
 * composer into the composer chain, and the late-reply conversation node.
 * Zero business face — data and verbs live on the matched carrier; t rides
 * the standard locale seat.
 * @param ctx - client root context.
 */
const SETTINGS_NS = 'better-ask-user-settings'
// Standalone first, then Better DSH and the legacy Apollo integration aliases.
// The profile inserts the row from its bundle patch, so the Plugins page looks
// the page up as '<declaring bundle>#dsh-better-ask-user'.
const ROW_CONFIG_KEYS = Object.freeze([
  'dsh-better-ask-user#dsh-better-ask-user',
  'dsh-better-dsh#dsh-better-ask-user',
  '@menghuan1918/dsh-apollo#dsh-better-ask-user',
  'dsh-apollo#dsh-better-ask-user',
])

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-user-questions: dictionaries')
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, { zh: settingsZh, en: settingsEn }), 'better-ask-user: settings dictionaries')
  ctx.effect(() => ctx.slots.inject('plugins.row.config', () => {
    const disposers: Array<() => void> = []
    for (const key of ROW_CONFIG_KEYS) {
      try {
        const dispose = ctx.slots.register({
          name: 'plugins.row.config',
          key,
          locale: SETTINGS_NS,
        } as any, SettingsEntry as any)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch {
        // A rejected alias must not prevent the other keys from registering.
      }
    }
    return () => { for (const dispose of disposers) dispose() }
  }), 'better-ask-user: row config page')
  const questionDraftStore = createQuestionDraftStore()
  const registerPendingInteraction = ctx.uiSession.registerPendingInteraction<PendingQuestion>(
    pending => pending.kind === 'plan-review' ? 2 : 1,
  )
  const cards = new QuestionCards(registerPendingInteraction)
  ctx.effect(() => () => { cards.dispose() }, 'ui-user-questions: cards')
  const disposePanels = ctx.reflect.provide('userQuestionPanels', {
    reveal: (sessionId, callId) => cards.reveal(sessionId, callId),
    review: (sessionId, callId, record) => cards.review(sessionId, callId, record),
  } satisfies UserQuestionPanels)
  ctx.effect(() => disposePanels, 'ui-user-questions: answer panels')
  ctx.effect(() => publishContinuedQuestions(ctx, cards), 'ui-user-questions: continued questions')
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'ask_user_question',
    locale: NS,
    // The host already owns this key at priority 0; lower priority shadows it.
    priority: -1,
    inject: (sessionId: SessionId) => ({
      revealPanel: (callId: string) => ctx.get('userQuestionPanels')?.reveal(sessionId, callId) ?? false,
      reviewPanel: (callId: string, record: UserQuestionRecord) => ctx.get('userQuestionPanels')?.review(sessionId, callId, record) ?? false,
      keyedHooks: {
        questionPanelLive: (callId: string) => cards.presence(sessionId, callId),
      },
    }),
  }, AskHistoryRow))
  ctx.slots.inject('conversation.composer', () => ctx.slots.register(
    {
      name: 'conversation.composer',
      select: ({ pendingInteraction }: ComposerChainProps): PendingQuestion | null =>
        pendingInteraction instanceof PendingQuestion ? pendingInteraction : null,
      locale: NS,
      store: questionDraftStore,
      inject: () => ({ keyedHooks: { questionCard: (key: string) => cards.source(key) } }),
      children: { 'conversation.plan-review.actions': { kind: 'list', scope: 'session' } },
    },
    QuestionComposer,
  ))
  ctx.uiConversation.events.register(questionReplyDefinition)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'question-reply',
    locale: NS,
  }, QuestionReplyView))
  ctx.remote.$on('user-questions/request', function (this: ClientContext, request: ClientQuestionRequest, next: ClientQuestionNext) {
    return answerQuestion(ctx, this, request, next, cards)
  })
}

// Exported for the built-closure behavior tests; the client loader ignores it.
export { PendingQuestion, QuestionCards, SettingsEntry }
