/**
 * Built-in platform registration entrypoint.
 *
 * Importing this module registers `workbuddy-cn` and `workbuddy-intl` into the
 * default platform registry.
 */

import { registerPlatform } from '#platforms/registry'

import { workbuddyCn } from './workbuddy/cn.js'
import { workbuddyIntl } from './workbuddy/intl.js'

export const BUILTIN_PLATFORMS = Object.freeze([workbuddyCn, workbuddyIntl])

/**
 * Register all built-in platforms on a target registry (or the default registry).
 *
 * @param {{ register: (platform: object, options?: { replace?: boolean }) => object }} [registry]
 * @param {{ replace?: boolean }} [options]
 * @returns {Array<object>}
 */
export function registerBuiltinPlatforms(registry, options = { replace: true }) {
  const registered = []
  for (const platform of BUILTIN_PLATFORMS) {
    if (registry && typeof registry.register === 'function') {
      registered.push(registry.register(platform, options))
    } else {
      registered.push(registerPlatform(platform, options))
    }
  }
  return registered
}

registerBuiltinPlatforms(undefined, { replace: true })
