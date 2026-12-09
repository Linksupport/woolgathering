/**
 * Gateway Retry + Failover orchestrator and cross-platform model merger.
 *
 * Enforces every routing invariant:
 * - Red Line 4: once any deliverable chunk is emitted (`emittedAnyChunk = true`),
 *   retries and account switches are strictly forbidden.
 * - `QUOTA` (14018), `RATE_WINDOW_EXCEEDED` (6004), and `MODEL_DENIED`
 *   (11158 / permission 11102) fail over immediately (0 delay) within the same
 *   `${platform}/${unit}` group before first chunk.
 * - Pure `MODEL_NOT_FOUND` (11102 service info not found) refreshes catalog in
 *   background and fails fast WITHOUT switching accounts.
 * - Transient `RATE_LIMIT` (6020 / model busy) and `TRANSPORT` perform bounded
 *   abortable backoff retries before first chunk (replacing DSH's `dsh-llm-retry`).
 * - `/v1/models` strictly deduplicates bare model IDs across platforms and
 *   accounts; optional `includePrefixed` adds `${platform}/${id}` aliases.
 */

import { computeAffinityKey, parseModelTarget } from '#core/pool/index'
import { createLogger } from '#core/logger'

export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([300, 900])

function abortableSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function makeGatewayError(classified) {
  const err = new Error(classified.message || 'Upstream request failed')
  err.name = 'GatewayError'
  err.classified = classified
  err.code = classified.code
  return err
}

function classifyFallbackError(platform, error) {
  if (platform && typeof platform.classifyError === 'function') {
    return platform.classifyError(error)
  }
  return {
    code: typeof error?.code === 'string' ? error.code : 'SERVER',
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
    switchAccount: false
  }
}

function isDeliverableChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) return true
  if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) return true
  if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') return true
  return false
}

/**
 * Execute a chat completion stream with pre-first-chunk failover + backoff retry.
 *
 * Yields internal normalized chunks (`text-delta`, `reasoning-delta`,
 * `block-end` for `tool-call`, `usage`, `finish`).
 *
 * @param {object} options
 * @param {import('#core/pool/credit-pool').CreditPool} options.pool
 * @param {(platformId: string) => object | undefined} options.getPlatform
 * @param {() => Array<object>} options.listPlatforms
 * @param {object} options.request - validated request from `validateChatRequest`
 * @param {string} [options.apiKeyId]
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.logger]
 * @param {number[]} [options.retryDelaysMs]
 */
export async function* executeChatStream(options) {
  const {
    pool,
    getPlatform,
    listPlatforms,
    request,
    apiKeyId = 'anonymous',
    signal,
    logger = createLogger({ prefix: '[woolgathering:router]' }),
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS
  } = options

  const knownPlatforms = new Set((listPlatforms?.() ?? []).map((platform) => platform.id))
  const { platformId: requestedPlatformId, modelId } = parseModelTarget(request.model, knownPlatforms)

  const affinityKey = computeAffinityKey({
    apiKeyId,
    model: request.model,
    system: request.system,
    messages: request.messages
  })

  const tried = new Set()
  let lockedGroupKey
  let emittedAnyChunk = false
  let lastClassified
  let previousAccountId

  for (;;) {
    if (signal?.aborted) {
      throw makeGatewayError({ code: 'TRANSPORT', message: 'Client aborted request', retryable: false, switchAccount: false })
    }

    const picked = pool.pickAccount({
      affinityKey,
      platformId: requestedPlatformId,
      groupKey: lockedGroupKey,
      modelId,
      tried
    })

    if (!picked) {
      if (lastClassified) {
        throw makeGatewayError(lastClassified)
      }
      throw makeGatewayError({
        code: 'NO_AVAILABLE_ACCOUNT',
        message: requestedPlatformId
          ? `平台 ${requestedPlatformId} 当前没有可用的已登录账号`
          : '当前没有可用的已登录账号（请检查登录状态、额度余额或冷却状态）',
        retryable: false,
        switchAccount: false
      })
    }

    const account = picked.account
    const platform = getPlatform(account.platform)
    if (!platform) {
      tried.add(account.id)
      continue
    }

    // Lock failover within the same `${platform}/${unit}` group (Red Line 3)
    if (lockedGroupKey === undefined && typeof account.groupKey === 'string' && account.groupKey.length > 0) {
      lockedGroupKey = account.groupKey
    }

    if (previousAccountId !== undefined && previousAccountId !== account.id) {
      pool.recordSwitch({
        from: previousAccountId,
        to: account.id,
        model: modelId,
        code: lastClassified?.code ?? '',
        reason: lastClassified?.message ?? ''
      })
    }

    let sameAccountRetries = 0

    for (;;) {
      let streamError
      let sawErrorFinish
      try {
        const upstreamStream = platform.chat(
          {
            model: modelId,
            messages: request.messages,
            stream: true,
            ...(request.system !== undefined ? { system: request.system } : {}),
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
            ...(request.stop !== undefined ? { stop: request.stop } : {}),
            ...(request.tools !== undefined ? { tools: request.tools } : {}),
            ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
            ...(picked.sessionId ? { sessionId: picked.sessionId } : {}),
            ...(signal ? { signal } : {})
          },
          account,
          { logger }
        )

        for await (const chunk of upstreamStream) {
          if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
            sawErrorFinish = chunk
            break
          }
          if (isDeliverableChunk(chunk)) {
            if (!emittedAnyChunk) {
              emittedAnyChunk = true
              pool.recordActive(account.id)
            }
          }
          yield chunk
        }
      } catch (error) {
        streamError = error
      }

      if (streamError === undefined && sawErrorFinish === undefined) {
        pool.recordActive(account.id)
        return
      }

      const rawError = streamError ?? {
        name: 'LlmError',
        code: sawErrorFinish.reason?.failure?.code ?? 'SERVER',
        message: sawErrorFinish.reason?.failure?.message ?? 'Upstream stream failed',
        status: sawErrorFinish.reason?.failure?.status,
        resetAt: sawErrorFinish.reason?.failure?.resetAt,
        failure: sawErrorFinish.reason?.failure
      }

      const classified = classifyFallbackError(platform, rawError)
      lastClassified = classified

      // Red Line 4: once any chunk was delivered, NEVER retry or switch accounts.
      if (emittedAnyChunk) {
        throw makeGatewayError(classified)
      }

      if (signal?.aborted) {
        throw makeGatewayError(classified)
      }

      // Pure 11102 (MODEL_NOT_FOUND): refresh catalog in background and fail fast without switching.
      if (classified.code === 'MODEL_NOT_FOUND') {
        if (typeof platform.listModels === 'function') {
          void platform.listModels(account, { refresh: true, logger }).catch(() => {})
        }
        throw makeGatewayError(classified)
      }

      // Account-level failover errors: mark state & break inner loop to pick next account.
      if (classified.code === 'QUOTA') {
        pool.markExhausted(account.id, '14018')
        tried.add(account.id)
        previousAccountId = account.id
        // Best-effort refresh so next pick sees latest balances
        await pool.refresh({ force: true }).catch(() => {})
        break
      }

      if (classified.code === 'RATE_WINDOW_EXCEEDED') {
        pool.setCooldown(account.id, classified.resetAt, '6004')
        tried.add(account.id)
        previousAccountId = account.id
        break
      }

      if (classified.code === 'MODEL_DENIED') {
        pool.markModelDenied(account.id, modelId)
        tried.add(account.id)
        previousAccountId = account.id
        break
      }

      // Transient errors (6020 queue, model busy, TRANSPORT): short abortable backoff retry.
      if (classified.retryable === true && sameAccountRetries < retryDelaysMs.length) {
        const delayMs = retryDelaysMs[sameAccountRetries]
        sameAccountRetries += 1
        logger.warn(`账号 ${account.id} 遭遇瞬时错误（${classified.code}），${delayMs}ms 后第 ${sameAccountRetries}/${retryDelaysMs.length} 次退避重试`)
        await abortableSleep(delayMs, signal)
        continue
      }

      // Non-retryable, non-switchable error: fail fast.
      throw makeGatewayError(classified)
    }
  }
}

/**
 * Merge and strictly deduplicate models across all enabled, logged-in accounts.
 *
 * @param {object} options
 * @param {import('#core/pool/credit-pool').CreditPool} options.pool
 * @param {(platformId: string) => object | undefined} options.getPlatform
 * @param {boolean} [options.includePrefixed]
 * @param {boolean} [options.refresh]
 * @param {object} [options.logger]
 * @returns {Promise<Array<object>>}
 */
export async function listMergedModels(options) {
  const {
    pool,
    getPlatform,
    includePrefixed = false,
    refresh = false,
    logger = createLogger({ prefix: '[woolgathering:models]' })
  } = options

  const snap = pool.snapshot()
  const activeAccounts = []
  for (const group of Object.values(snap.groups)) {
    for (const acc of group.accounts) {
      if (acc.enabled && acc.loggedIn) activeAccounts.push(acc)
    }
  }

  const created = Math.floor(Date.now() / 1000)
  /** @type {Map<string, { id: string, owned_by: string, platforms: Set<string> }>} */
  const bareById = new Map()
  /** @type {Map<string, { id: string, owned_by: string, platforms: Set<string> }>} */
  const prefixedById = new Map()

  await Promise.all(activeAccounts.map(async (acc) => {
    const platform = getPlatform(acc.platform)
    if (!platform || typeof platform.listModels !== 'function') return
    try {
      const prefs = typeof platform.getModelPrefs === 'function' ? platform.getModelPrefs() : undefined
      const useEnabledFilter = prefs && prefs.updatedAt > 0
      const avail = typeof platform.getModelAvailability === 'function' ? platform.getModelAvailability(acc)?.models : undefined
      const models = await platform.listModels(acc, {
        refresh,
        ...(useEnabledFilter ? { enabledOnly: true } : {}),
        logger
      })
      for (const model of models ?? []) {
        const id = typeof model?.id === 'string' ? model.id.trim() : ''
        if (id.length === 0) continue
        const verdict = avail && Object.hasOwn(avail, id) ? avail[id]?.state : undefined
        if (verdict === 'dead' || verdict === 'denied') continue

        let bare = bareById.get(id)
        if (!bare) {
          bare = { id, owned_by: acc.platform, platforms: new Set([acc.platform]) }
          bareById.set(id, bare)
        } else {
          bare.platforms.add(acc.platform)
        }

        if (includePrefixed) {
          const prefixedId = `${acc.platform}/${id}`
          if (!prefixedById.has(prefixedId)) {
            prefixedById.set(prefixedId, {
              id: prefixedId,
              owned_by: acc.platform,
              platforms: new Set([acc.platform])
            })
          }
        }
      }
    } catch (error) {
      logger.warn(`拉取账号 ${acc.id} (${acc.platform}) 模型目录失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }))

  const toOpenAiModel = (entry) => ({
    id: entry.id,
    object: 'model',
    created,
    owned_by: entry.owned_by,
    platforms: [...entry.platforms]
  })

  const bareList = [...bareById.values()].map(toOpenAiModel).sort((a, b) => a.id.localeCompare(b.id))
  if (!includePrefixed) return bareList
  const prefixedList = [...prefixedById.values()].map(toOpenAiModel).sort((a, b) => a.id.localeCompare(b.id))
  return [...bareList, ...prefixedList]
}
