/**
 * Platform registry for managing validated `PlatformContract` implementations.
 */

import { assertPlatformContract } from './contract.js'

/**
 * Create an isolated platform registry instance.
 *
 * @returns {{
 *   register: (platform: object, options?: { replace?: boolean }) => object,
 *   get: (id: string) => object | undefined,
 *   has: (id: string) => boolean,
 *   list: () => Array<object>,
 *   listInfos: () => Array<object>,
 *   unregister: (id: string) => boolean
 * }}
 */
export function createPlatformRegistry() {
  const platforms = new Map()

  function register(platform, options = {}) {
    assertPlatformContract(platform)
    const replace = options?.replace === true
    if (platforms.has(platform.id) && !replace) {
      throw new Error(`Platform already registered: ${platform.id}`)
    }
    platforms.set(platform.id, platform)
    return platform
  }

  function get(id) {
    return platforms.get(id)
  }

  function has(id) {
    return platforms.has(id)
  }

  function list() {
    return Array.from(platforms.values())
  }

  function listInfos() {
    return list().map((platform) => platform.info())
  }

  function unregister(id) {
    return platforms.delete(id)
  }

  return {
    register,
    get,
    has,
    list,
    listInfos,
    unregister
  }
}

const defaultRegistry = createPlatformRegistry()

export function registerPlatform(platform, options) {
  return defaultRegistry.register(platform, options)
}

export function getPlatform(id) {
  return defaultRegistry.get(id)
}

export function hasPlatform(id) {
  return defaultRegistry.has(id)
}

export function listPlatforms() {
  return defaultRegistry.list()
}

export function listPlatformInfos() {
  return defaultRegistry.listInfos()
}

export function unregisterPlatform(id) {
  return defaultRegistry.unregister(id)
}
