/**
 * Barrel exports for `#core/pool/*`.
 */

export {
  DEFAULT_AFFINITY_MAX_ENTRIES,
  DEFAULT_AFFINITY_TTL_MS,
  SessionAffinityStore,
  computeAffinityKey,
  createSessionAffinity,
  generateSessionId
} from './affinity.js'

export {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  clampCooldownUntil,
  isAccountEligible,
  parseModelTarget,
  selectAccount
} from './failover.js'

export {
  CreditPool,
  DEFAULT_CHECKIN_BOOT_DELAY_MS,
  DEFAULT_MAX_HISTORY,
  DEFAULT_POOL_TTL_MS,
  createCreditPool
} from './credit-pool.js'
