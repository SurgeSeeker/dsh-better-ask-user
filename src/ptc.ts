/** Register ask_user_question for the shared PTC deadline exemption, with a local fallback. */
import type { Context } from '@deepseek-ai/cordis'

const ASK_TOOL = 'ask_user_question'
const SERVICE_LABEL = 'better-ask-user: PTC deadline exemption'
const FALLBACK_LABEL = 'better-ask-user: local PTC deadline exemption'

type BindingFunction = (args: unknown, signal?: AbortSignal) => unknown

interface PtcBindingNamespace {
  functions?: Record<string, BindingFunction>
  [key: string]: unknown
}

interface PtcRunSpec {
  timeoutMs?: number | null
  signal?: AbortSignal
  bindings?: PtcBindingNamespace[]
  [key: string]: unknown
}

interface PtcRunResult {
  error?: { kind?: string; message?: string; [key: string]: unknown }
  [key: string]: unknown
}

interface PtcRuntimeLike {
  timeout?: unknown
  run(this: PtcRuntimeLike, spec: PtcRunSpec): Promise<PtcRunResult>
}

function readService(target: unknown, name: string): unknown {
  if (target === null || typeof target !== 'object') return undefined
  const carrier = target as { get?: (key: string) => unknown; [key: string]: unknown }
  try {
    if (typeof carrier.get === 'function') return carrier.get(name)
    return carrier[name]
  } catch {
    return undefined
  }
}

function hasExemptBinding(bindings: PtcBindingNamespace[] | undefined, names: ReadonlyMap<string, number>): boolean {
  if (!Array.isArray(bindings) || names.size === 0) return false
  for (const namespace of bindings) {
    for (const toolName of Object.keys(namespace?.functions ?? {})) {
      if (names.has(toolName)) return true
    }
  }
  return false
}

function wrapNamespace(
  namespace: PtcBindingNamespace,
  names: ReadonlyMap<string, number>,
  pause: () => void,
  resume: () => void,
): PtcBindingNamespace {
  const functions: Record<string, BindingFunction> = Object.create(null) as Record<string, BindingFunction>
  for (const [toolName, fn] of Object.entries(namespace.functions ?? {})) {
    functions[toolName] = names.has(toolName)
      ? async (args: unknown, signal?: AbortSignal) => {
        pause()
        try {
          return signal === undefined ? await fn(args) : await fn(args, signal)
        } finally {
          resume()
        }
      }
      : fn
  }
  return { ...namespace, functions }
}

function deadlineMessage(timeoutMs: number): string {
  return 'execution deadline reached (' + timeoutMs + 'ms)'
}

async function runWithPausedDeadline(
  runtime: PtcRuntimeLike,
  spec: PtcRunSpec,
  original: PtcRuntimeLike['run'],
  names: ReadonlyMap<string, number>,
  controllers: Set<AbortController>,
): Promise<PtcRunResult> {
  const controller = new AbortController()
  controllers.add(controller)
  const signal = spec.signal === undefined
    ? controller.signal
    : AbortSignal.any([spec.signal, controller.signal])
  let settled = false
  let remaining = spec.timeoutMs as number
  let deadlineAt = performance.now() + remaining
  let paused = 0
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const fire = (): void => {
    if (expired) return
    expired = true
    controller.abort('execution deadline reached')
  }
  const arm = (ms: number): void => {
    deadlineAt = performance.now() + ms
    timer = setTimeout(fire, ms)
  }
  const pause = (): void => {
    if (paused === 0) {
      remaining = Math.max(0, deadlineAt - performance.now())
      clearTimeout(timer)
      timer = undefined
    }
    paused += 1
  }
  const resume = (): void => {
    if (paused === 0) return
    paused -= 1
    if (paused > 0 || expired || settled || signal.aborted) return
    if (remaining <= 0) fire()
    else arm(remaining)
  }

  timer = setTimeout(fire, remaining)
  const bindings = (spec.bindings ?? []).map(namespace => wrapNamespace(namespace, names, pause, resume))
  try {
    const result = await original.call(runtime, { ...spec, bindings, timeoutMs: null, signal })
    if (expired && spec.signal?.aborted !== true && result?.error?.kind === 'abort') {
      const cleared = result.error.message?.endsWith('; retained variables were cleared')
        ? '; retained variables were cleared' : ''
      return { ...result, error: { ...result.error, kind: 'timeout', message: deadlineMessage(spec.timeoutMs as number) + cleared } }
    }
    return result
  } finally {
    settled = true
    clearTimeout(timer)
    controllers.delete(controller)
  }
}

interface LocalExemption {
  readonly supported: boolean
  register(toolName: string): () => void
  deactivate(): void
  dispose(): void
}

function createLocalExemption(runtime: PtcRuntimeLike | undefined): LocalExemption {
  const names = new Map<string, number>()
  const controllers = new Set<AbortController>()
  let original: PtcRuntimeLike['run'] | undefined
  let wrapped: PtcRuntimeLike['run'] | undefined
  let proto: PtcRuntimeLike | undefined
  let installed = false
  let supported = false
  try {
    supported = runtime?.timeout !== undefined
  } catch {
    supported = false
  }

  const ensureInstalled = (): void => {
    if (!supported || installed || runtime === undefined) return
    proto = Object.getPrototypeOf(runtime) as PtcRuntimeLike
    if (typeof proto?.run !== 'function') return
    const previous = proto.run
    original = previous
    wrapped = function betterAskPtcRun(this: PtcRuntimeLike, spec: PtcRunSpec): Promise<PtcRunResult> {
      if (typeof spec?.timeoutMs !== 'number' || !hasExemptBinding(spec?.bindings, names)) {
        return previous.call(this, spec)
      }
      return runWithPausedDeadline(this, spec, previous, names, controllers)
    }
    proto.run = wrapped
    installed = true
  }

  const deactivate = (): void => {
    names.clear()
    if (!installed || proto === undefined) return
    if (proto.run === wrapped) proto.run = original!
    installed = false
    original = undefined
    wrapped = undefined
  }

  const dispose = (): void => {
    for (const controller of controllers) controller.abort('better-ask-user PTC exemption disposed')
    controllers.clear()
    deactivate()
  }

  const register = (toolName: string): (() => void) => {
    if (typeof toolName !== 'string' || toolName.length === 0) {
      throw new TypeError('better-ask-user PTC exemption requires a non-empty tool name')
    }
    if (!supported) return () => {}
    ensureInstalled()
    if (!installed) return () => {}
    names.set(toolName, (names.get(toolName) ?? 0) + 1)
    let active = true
    return () => {
      if (!active) return
      active = false
      const count = names.get(toolName)
      if (count === undefined) return
      if (count <= 1) names.delete(toolName)
      else names.set(toolName, count - 1)
      if (names.size === 0) deactivate()
    }
  }

  return { supported, register, deactivate, dispose }
}

/**
 * Register ask_user_question with dsh-better-ptc when it is mounted. If that
 * shared service never becomes available, patch the mounted PTC runtime
 * locally so waiting questions still pause run_code's elapsed deadline.
 */
export function mountPtcExemption(ctx: Context) {
  if (typeof ctx.inject !== 'function') return
  let viaService = false
  let fallback: LocalExemption | undefined

  const retireFallback = (abort: boolean): void => {
    if (fallback === undefined) return
    const current = fallback
    fallback = undefined
    if (abort) current.dispose()
    else current.deactivate()
  }

  ctx.inject(['betterPtc'], (runtime) => {
    const service = readService(runtime, 'betterPtc') as { register?: (name: string) => () => void } | undefined
    if (service === undefined || typeof service.register !== 'function') return
    viaService = true
    retireFallback(false)
    const dispose = service.register(ASK_TOOL)
    if (typeof runtime?.effect === 'function') {
      runtime.effect(() => dispose, SERVICE_LABEL)
    }
  })

  if (viaService) return

  const installFallback = (runtimeCtx: unknown): void => {
    if (viaService || fallback !== undefined) return
    if (readService(runtimeCtx, 'betterPtc') !== undefined) {
      viaService = true
      return
    }
    const runtime = readService(runtimeCtx, 'ptcRuntime') as PtcRuntimeLike | undefined
    if (runtime === undefined) return
    const local = createLocalExemption(runtime)
    if (!local.supported) return
    local.register(ASK_TOOL)
    fallback = local
    const owner = runtimeCtx as { effect?: (callback: () => unknown, label?: string) => unknown }
    if (typeof owner.effect === 'function') {
      owner.effect(() => () => {
        if (fallback === local) fallback = undefined
        local.dispose()
      }, FALLBACK_LABEL)
    }
  }

  ctx.inject(['ptcRuntime'], (runtimeCtx) => {
    const owner = runtimeCtx as { effect?: (callback: () => unknown, label?: string) => unknown }
    if (typeof owner.effect === 'function') {
      owner.effect(() => () => {
        if (fallback !== undefined) retireFallback(true)
      }, FALLBACK_LABEL + ' cleanup')
    }
    installFallback(runtimeCtx)
  })
}