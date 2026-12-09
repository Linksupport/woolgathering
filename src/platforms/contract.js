/**
 * Platform adapter contract and validation helpers.
 *
 * Every upstream platform integration (e.g. `workbuddy-cn`, `workbuddy-intl`)
 * implements this contract so the pool, gateway, and Web UI can interact with
 * heterogeneous providers uniformly without coupling to platform internals.
 */

/**
 * Canonical capability flag names declared on `platform.capabilities`.
 */
export const CAPABILITY_KEYS = Object.freeze([
  'login',
  'checkin',
  'freeProbe',
  'hasBusy',
  'streaming',
  'nonStreaming',
  'tools',
  'vision',
  'reasoning'
])

/**
 * Required method names on every `PlatformContract` implementation.
 */
export const REQUIRED_CONTRACT_METHODS = Object.freeze([
  'info',
  'beginLogin',
  'refreshToken',
  'getCredits',
  'listModels',
  'resolveModel',
  'chat',
  'classifyError'
])

const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9-]*$/

/**
 * Base contract and JSDoc interface for a woolgathering platform adapter.
 */
export class PlatformContract {
  /**
   * Construct a platform contract instance from an optional metadata descriptor.
   *
   * @param {object} [descriptor]
   * @param {string} [descriptor.id] - Platform identifier matching `/^[a-z0-9][a-z0-9-]*$/`.
   * @param {string} [descriptor.displayName] - Human-readable platform display name.
   * @param {string} [descriptor.creditUnit] - Quota pool unit (e.g. `'credits'`, `'usd'`).
   * @param {Record<string, boolean>} [descriptor.capabilities] - Explicit boolean flags for `CAPABILITY_KEYS`.
   */
  constructor(descriptor = {}) {
    const src = descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor) ? descriptor : {}
    if (src.id !== undefined) this.id = src.id
    if (src.displayName !== undefined) this.displayName = src.displayName
    if (src.creditUnit !== undefined) this.creditUnit = src.creditUnit
    if (src.capabilities && typeof src.capabilities === 'object' && !Array.isArray(src.capabilities)) {
      this.capabilities = { ...src.capabilities }
    }
  }

  /**
   * Return static platform metadata and capability flags.
   *
   * Invocation timing: called synchronously at registration (`registry.register`)
   * and during platform inspection (`/admin/api/platforms`).
   *
   * @returns {{ id: string, displayName: string, creditUnit: string, capabilities: Record<string, boolean> }}
   */
  info() {
    return {
      id: this.id,
      displayName: this.displayName,
      creditUnit: this.creditUnit,
      capabilities: this.capabilities && typeof this.capabilities === 'object' && !Array.isArray(this.capabilities)
        ? { ...this.capabilities }
        : {}
    }
  }

  /**
   * Start an interactive login flow for an account.
   *
   * Invocation timing: called when the user triggers interactive sign-in via CLI
   * or the local Web UI.
   *
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<{ started: boolean, url?: string, pending?: Promise<unknown> }>}
   */
  async beginLogin(_account, _options) {
    throw new Error('Not implemented: beginLogin')
  }

  /**
   * Refresh the account's access credential.
   *
   * Invocation timing: called by the 10-minute token keepalive scheduler or on
   * an upstream HTTP 401/403 retry (strictly decoupled from balance polling).
   *
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<{ refreshed: boolean, reason?: string }>}
   */
  async refreshToken(_account, _options) {
    throw new Error('Not implemented: refreshToken')
  }

  /**
   * Query remaining account credits/quota in `this.creditUnit`.
   *
   * Invocation timing: called by the 60-second balance poll, startup refresh,
   * and post-checkin balance refresh.
   *
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<{ remaining: number, total?: number, unit: string, raw?: unknown }>}
   */
  async getCredits(_account, _options) {
    throw new Error('Not implemented: getCredits')
  }

  /**
   * List normalized models available to the given account.
   *
   * Invocation timing: called by `/v1/models` aggregation, catalog refresh, and
   * Web UI model listing.
   *
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<Array<object>>}
   */
  async listModels(_account, _options) {
    throw new Error('Not implemented: listModels')
  }

  /**
   * Resolve metadata for a specific model identifier.
   *
   * Invocation timing: called immediately before routing a `/v1/chat/completions`
   * request to validate model metadata and capabilities.
   *
   * @param {string} _modelId
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<{ id: string, name: string, contextWindow?: number, maxTokens?: number, inputModalities: string[], reasoning?: object }>}
   */
  async resolveModel(_modelId, _account, _options) {
    throw new Error('Not implemented: resolveModel')
  }

  /**
   * Execute a chat completion request (streaming or non-streaming).
   *
   * Invocation timing: called by the gateway `/v1/chat/completions` handler for
   * both `stream: true` and `stream: false`.
   *
   * @param {object} _request
   * @param {object} _account
   * @param {object} [_options]
   * @returns {AsyncIterable<object> | Promise<object>}
   */
  chat(_request, _account, _options) {
    throw new Error('Not implemented: chat')
  }

  /**
   * Normalize an upstream failure or HTTP response into a gateway error category
   * (`QUOTA`, `RATE_WINDOW_EXCEEDED`, `RATE_LIMIT`, `DENIED`, `MODEL_NOT_FOUND`,
   * `AUTH`, `BLOCKED`, `TRANSPORT`, `INVALID_REQUEST`, `SERVER`).
   *
   * Invocation timing: called by the retry/failover scheduler whenever an
   * upstream request fails or returns a non-2xx response.
   *
   * @param {unknown} _errorOrResponse
   * @returns {{ code: string, message: string, retryable?: boolean, switchAccount?: boolean, status?: number }}
   */
  classifyError(_errorOrResponse) {
    throw new Error('Not implemented: classifyError')
  }

  /**
   * Perform daily check-in for the account (required when `capabilities.checkin === true`).
   *
   * Invocation timing: called on startup, at local midnight rollover, or on
   * explicit manual trigger from CLI/Web UI.
   *
   * @param {object} _account
   * @param {object} [_options]
   * @returns {Promise<object>}
   */
  async checkin(_account, _options) {
    throw new Error('Not implemented: checkin')
  }

  /**
   * Probe single-model availability (optional; obeys `capabilities.freeProbe`).
   *
   * Invocation timing: called during periodic or manual availability sweeps.
   *
   * @param {object} _account
   * @param {string} _modelId
   * @param {object} [_options]
   * @returns {Promise<object>}
   */
  async probeModel(_account, _modelId, _options) {
    throw new Error('Not implemented: probeModel')
  }
}

/**
 * Validate a platform instance or descriptor object against `PlatformContract`.
 * Safe on `null`, `undefined`, and non-object inputs (never throws).
 *
 * @param {unknown} platform
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePlatformContract(platform) {
  const errors = []
  if (platform === null || typeof platform !== 'object' || Array.isArray(platform)) {
    return { valid: false, errors: ['platform must be a non-null object'] }
  }

  if (typeof platform.id !== 'string' || !PLATFORM_ID_RE.test(platform.id)) {
    errors.push('id must be a string matching /^[a-z0-9][a-z0-9-]*$/')
  }

  if (typeof platform.displayName !== 'string' || platform.displayName.trim().length === 0) {
    errors.push('displayName must be a non-empty string')
  }

  if (typeof platform.creditUnit !== 'string' || platform.creditUnit.trim().length === 0) {
    errors.push('creditUnit must be a non-empty string')
  }

  const caps = platform.capabilities
  if (caps === null || typeof caps !== 'object' || Array.isArray(caps)) {
    errors.push('capabilities must be a non-null object')
  } else {
    for (const key of CAPABILITY_KEYS) {
      if (typeof caps[key] !== 'boolean') {
        errors.push(`capabilities.${key} must be a boolean`)
      }
    }
  }

  for (const method of REQUIRED_CONTRACT_METHODS) {
    if (typeof platform[method] !== 'function') {
      errors.push(`missing required method: ${method}()`)
    }
  }

  if (caps && typeof caps === 'object' && !Array.isArray(caps) && caps.checkin === true) {
    if (typeof platform.checkin !== 'function') {
      errors.push('capabilities.checkin is true so checkin() method is required')
    }
  }

  if (platform.probeModel !== undefined && typeof platform.probeModel !== 'function') {
    errors.push('probeModel must be a function when provided')
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Assert that `platform` satisfies `PlatformContract`, throwing `TypeError` on
 * any violation and returning `platform` when valid.
 *
 * @template T
 * @param {T} platform
 * @returns {T}
 */
export function assertPlatformContract(platform) {
  const result = validatePlatformContract(platform)
  if (!result.valid) {
    throw new TypeError(`Invalid platform contract: ${result.errors.join('; ')}`)
  }
  return platform
}
