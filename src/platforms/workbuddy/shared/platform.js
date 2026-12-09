/**
 * Shared WorkBuddy platform adapter implementing `PlatformContract`.
 *
 * Isolates per-`(accountId, dataDir)` `WorkBuddyAdapter` instances so model
 * catalogs, availability ledgers, and preferences never leak across accounts,
 * while forwarding per-call `options.sessionId` for concurrent session isolation.
 */

import { PlatformContract } from '#platforms/contract'
import { createLogger } from '#core/logger'

import {
  accountStatus,
  beginLogin,
  freshToken,
  logoutAccount,
  refreshAccount,
  resolveAccountId
} from './auth.js'
import {
  claimDailyCheckin,
  fetchCheckinStatus,
  fetchCredits
} from './credits.js'
import {
  chatRoutes,
  llmError,
  requestFailure,
  WorkBuddyAdapter
} from './adapter.js'
import {
  probeModel as probeModelFromAvailability,
  readAvailability,
  runSweep
} from './catalog/availability.js'
import { fetchBusyLevels, invalidateBusy } from './catalog/busy.js'
import { readPrefs, setEnabled } from './catalog/model-prefs.js'

const SWITCH_ACCOUNT_CODES = new Set([
  'QUOTA',
  'RATE_WINDOW_EXCEEDED',
  'MODEL_DENIED'
])

const RETRYABLE_CODES = new Set([
  'RATE_LIMIT',
  'TRANSPORT'
])

const KNOWN_ERROR_CODES = new Set([
  'QUOTA',
  'RATE_WINDOW_EXCEEDED',
  'MODEL_DENIED',
  'RATE_LIMIT',
  'TRANSPORT',
  'MODEL_NOT_FOUND',
  'AUTH',
  'BLOCKED',
  'INVALID_REQUEST',
  'CONTEXT_WINDOW_EXCEEDED',
  'EMPTY_RESPONSE',
  'SERVER',
  'MISSING_CREDENTIAL'
])

const TRANSPORT_CODE_RE = /^(?:ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/
const TRANSPORT_MSG_RE = /\b(?:fetch failed|network|socket|econnreset|econnrefused|etimedout|timed out|timeout|aborted|terminated)\b|^(?:GET|POST)\s+https?:\/\//i

function isKnownErrorCode(code) {
  return typeof code === 'string' && (KNOWN_ERROR_CODES.has(code) || /^HTTP_\d+$/.test(code))
}

function normalizeBodyText(body) {
  if (typeof body === 'string') return body
  if (body === undefined || body === null) return ''
  try {
    return JSON.stringify(body)
  } catch {
    return String(body)
  }
}

export class WorkBuddyPlatform extends PlatformContract {
  /**
   * @param {object} config
   */
  constructor(config) {
    const src = config && typeof config === 'object' ? config : {}
    super({
      id: src.id,
      displayName: src.displayName,
      creditUnit: src.creditUnit ?? 'credits',
      capabilities: { ...(src.capabilities ?? {}) }
    })
    this.config = {
      ...src,
      creditUnit: src.creditUnit ?? 'credits',
      capabilities: { ...(src.capabilities ?? {}) }
    }
    this.adapters = new Map()
  }

  /**
   * Return or create an isolated `WorkBuddyAdapter` for `(accountId, dataDir)`.
   *
   * @param {string | { id?: string }} account
   * @param {object} [options]
   * @returns {WorkBuddyAdapter}
   */
  adapterFor(account, options = {}) {
    const accountId = resolveAccountId(account)
    const dataDir = typeof options?.dataDir === 'string' && options.dataDir.length > 0 ? options.dataDir : ''
    const key = `${accountId}\0${dataDir}`
    let adapter = this.adapters.get(key)
    if (adapter === undefined) {
      adapter = new WorkBuddyAdapter(this.config, {
        accountId,
        ...(dataDir.length > 0 ? { dataDir } : {}),
        logger: options?.logger ?? createLogger({ prefix: `[${this.id}]` })
      })
      this.adapters.set(key, adapter)
    }
    return adapter
  }

  beginLogin(account, options = {}) {
    return beginLogin(account, this.config, options)
  }

  refreshToken(account, options = {}) {
    return refreshAccount(account, this.config, options)
  }

  getCredits(account, options = {}) {
    return fetchCredits(account, this.config, options)
  }

  checkin(account, options = {}) {
    return claimDailyCheckin(account, this.config, options)
  }

  getCheckinStatus(account, options = {}) {
    return fetchCheckinStatus(account, this.config, options)
  }

  listModels(account, options = {}) {
    return this.adapterFor(account, options).listModels(options)
  }

  resolveModel(modelId, account, options = {}) {
    return this.adapterFor(account, options).resolveModel(modelId)
  }

  /**
   * Execute a chat completion request.
   *
   * Returns an `AsyncIterable` synchronously when `request?.stream !== false`,
   * or a `Promise` resolving to the aggregated response when `request?.stream === false`.
   *
   * @param {object} request
   * @param {string | { id?: string }} account
   * @param {object} [options]
   * @returns {AsyncIterable<object> | Promise<object>}
   */
  chat(request, account, options = {}) {
    const adapter = this.adapterFor(account, options)
    const streamOptions = { ...request, ...options }
    if (request?.stream !== false) {
      return adapter.stream(streamOptions)
    }
    return this.#collectChat(adapter, streamOptions, request?.model ?? '')
  }

  async #collectChat(adapter, streamOptions, model) {
    let proseText = ''
    let reasoningText = ''
    const toolCalls = []
    let usage
    let finish

    for await (const chunk of adapter.stream(streamOptions)) {
      if (chunk.type === 'text-delta') {
        proseText += chunk.text ?? ''
      } else if (chunk.type === 'reasoning-delta') {
        reasoningText += chunk.text ?? ''
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        toolCalls.push({
          id: chunk.block.id,
          type: 'function',
          function: {
            name: chunk.block.name,
            arguments: chunk.block.arguments
          }
        })
      } else if (chunk.type === 'usage') {
        usage = chunk.usage
      } else if (chunk.type === 'finish') {
        finish = chunk
      }
    }

    if (finish?.reason?.kind === 'error') {
      const failure = finish.reason.failure ?? {}
      throw llmError(
        failure.message ?? 'Upstream error',
        failure.code ?? 'SERVER',
        {
          ...(failure.status === undefined ? {} : { status: failure.status }),
          ...(failure.resetAt === undefined ? {} : { resetAt: failure.resetAt })
        }
      )
    }

    return {
      id: finish?.response?.responseId ?? '',
      model,
      content: proseText,
      ...(reasoningText ? { reasoning: reasoningText } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      finish
    }
  }

  /**
   * Normalize an `LlmError`, `{ status, body }`, or generic `Error` into a
   * gateway-ready classification preserving `MODEL_DENIED`.
   *
   * @param {unknown} errorOrResponse
   * @returns {{ code: string, message: string, retryable: boolean, switchAccount: boolean, status?: number, resetAt?: number }}
   */
  classifyError(errorOrResponse) {
    if (errorOrResponse !== null && typeof errorOrResponse === 'object') {
      const hasFailureObj = typeof errorOrResponse.failure === 'object' && errorOrResponse.failure !== null
      const failure = hasFailureObj ? errorOrResponse.failure : undefined
      const rawCode = failure?.code ?? errorOrResponse.code
      const isLlm = errorOrResponse.name === 'LlmError' || hasFailureObj || isKnownErrorCode(rawCode)

      if (isLlm && isKnownErrorCode(rawCode)) {
        const status = typeof failure?.status === 'number'
          ? failure.status
          : (typeof errorOrResponse.status === 'number' ? errorOrResponse.status : undefined)
        const resetAt = typeof failure?.resetAt === 'number'
          ? failure.resetAt
          : (typeof errorOrResponse.resetAt === 'number' ? errorOrResponse.resetAt : undefined)
        const message = String(failure?.message ?? errorOrResponse.message ?? rawCode)
        return {
          code: rawCode,
          message,
          retryable: RETRYABLE_CODES.has(rawCode),
          switchAccount: SWITCH_ACCOUNT_CODES.has(rawCode),
          ...(status !== undefined ? { status } : {}),
          ...(resetAt !== undefined ? { resetAt } : {})
        }
      }

      if (typeof errorOrResponse.status === 'number' && Number.isFinite(errorOrResponse.status)) {
        const bodyText = normalizeBodyText(errorOrResponse.body ?? errorOrResponse.message)
        const normalized = requestFailure(this.id, errorOrResponse.status, bodyText)
        return this.classifyError(normalized)
      }

      const causeCode = typeof errorOrResponse.cause?.code === 'string' ? errorOrResponse.cause.code : ''
      const errCode = typeof rawCode === 'string' ? rawCode : causeCode
      const message = errorOrResponse instanceof Error
        ? errorOrResponse.message
        : String(errorOrResponse.message ?? errorOrResponse)
      const isTransport = errorOrResponse.name === 'AbortError'
        || errorOrResponse.name === 'TimeoutError'
        || TRANSPORT_CODE_RE.test(errCode)
        || TRANSPORT_CODE_RE.test(causeCode)
        || TRANSPORT_MSG_RE.test(message)
      const code = isTransport ? 'TRANSPORT' : 'SERVER'
      return {
        code,
        message,
        retryable: RETRYABLE_CODES.has(code),
        switchAccount: false
      }
    }

    const message = String(errorOrResponse ?? 'Unknown error')
    const code = TRANSPORT_MSG_RE.test(message) ? 'TRANSPORT' : 'SERVER'
    return {
      code,
      message,
      retryable: RETRYABLE_CODES.has(code),
      switchAccount: false
    }
  }

  probeModel(account, modelId, options = {}) {
    const accountId = resolveAccountId(account)
    return probeModelFromAvailability(this.config, modelId, {
      chatRoutes: () => chatRoutes(this.config),
      ...options,
      freshToken: options.freshToken ?? ((cfg) => freshToken(accountId, cfg, { logger: options.logger }))
    })
  }

  logout(account, options = {}) {
    return logoutAccount(account, this.config, options)
  }

  status(account) {
    return accountStatus(account, this.config)
  }

  getBusyLevels(account, ids = [], options = {}) {
    const accountId = resolveAccountId(account)
    if (options.refresh === true) {
      invalidateBusy(this.id)
    }
    return fetchBusyLevels(this.config, ids, {
      chatRoutes: () => chatRoutes(this.config),
      ...options,
      freshToken: options.freshToken ?? ((cfg) => freshToken(accountId, cfg, { logger: options.logger }))
    })
  }

  getModelAvailability(account, options = {}) {
    const accountId = resolveAccountId(account)
    const ledger = readAvailability(this.id, accountId, options)
    return {
      savedAt: ledger.savedAt,
      lastSweepAt: ledger.lastSweepAt,
      models: Object.fromEntries(ledger.models.entries())
    }
  }

  async sweepModels(account, ids = [], options = {}) {
    const accountId = resolveAccountId(account)
    const res = await runSweep(this.config, ids, {
      manual: true,
      account: accountId,
      chatRoutes: () => chatRoutes(this.config),
      ...options,
      freshToken: options.freshToken ?? ((cfg) => freshToken(accountId, cfg, { logger: options.logger }))
    })
    this.adapterFor(account, options).invalidateCatalog()
    return res
  }

  getModelPrefs(options = {}) {
    const prefs = readPrefs(this.id, options)
    return {
      enabled: [...prefs.enabled],
      loggedOut: prefs.loggedOut,
      updatedAt: prefs.updatedAt
    }
  }

  setModelsEnabled(ids, enabled, options = {}) {
    return setEnabled(this.id, ids, enabled, options)
  }
}

export function createWorkBuddyPlatform(config) {
  return new WorkBuddyPlatform(config)
}
