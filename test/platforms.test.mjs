import assert from 'node:assert/strict'
import test from 'node:test'

import {
  assertPlatformContract,
  CAPABILITY_KEYS,
  PlatformContract,
  REQUIRED_CONTRACT_METHODS,
  validatePlatformContract
} from '#platforms/contract'
import {
  createPlatformRegistry,
  getPlatform,
  hasPlatform,
  listPlatformInfos,
  listPlatforms,
  registerPlatform,
  unregisterPlatform
} from '#platforms/registry'

function makeCapabilities(overrides = {}) {
  return {
    login: true,
    checkin: false,
    freeProbe: false,
    hasBusy: false,
    streaming: true,
    nonStreaming: true,
    tools: true,
    vision: true,
    reasoning: true,
    ...overrides
  }
}

function makeMockPlatform(overrides = {}) {
  const id = overrides.id ?? 'mock-cn'
  const displayName = overrides.displayName ?? 'Mock Platform'
  const creditUnit = overrides.creditUnit ?? 'credits'
  const capabilities = makeCapabilities(overrides.capabilities)
  const platform = {
    id,
    displayName,
    creditUnit,
    capabilities,
    info() {
      return { id: this.id, displayName: this.displayName, creditUnit: this.creditUnit, capabilities: { ...this.capabilities } }
    },
    async beginLogin() { return { started: true, url: 'https://example.invalid/login', pending: true } },
    async refreshToken() { return { refreshed: true } },
    async getCredits() { return { remaining: 100, total: 200, unit: this.creditUnit } },
    async listModels() { return [] },
    async resolveModel(modelId) { return { id: modelId, name: modelId, inputModalities: ['text'] } },
    async chat() { return { id: 'chat-1', choices: [] } },
    classifyError() { return 'SERVER' }
  }
  if (capabilities.checkin || overrides.withCheckin) {
    platform.checkin = async () => ({ checkedIn: true })
  }
  return { ...platform, ...overrides.extra }
}

test('platforms/contract validates descriptor, capabilities, required methods, and conditional checkin', () => {
  assert.ok(Array.isArray(CAPABILITY_KEYS))
  for (const key of ['login', 'checkin', 'freeProbe', 'hasBusy', 'streaming', 'nonStreaming', 'tools', 'vision', 'reasoning']) {
    assert.ok(CAPABILITY_KEYS.includes(key), `Missing capability key ${key}`)
  }
  assert.ok(Array.isArray(REQUIRED_CONTRACT_METHODS))
  for (const method of ['info', 'beginLogin', 'refreshToken', 'getCredits', 'listModels', 'resolveModel', 'chat', 'classifyError']) {
    assert.ok(REQUIRED_CONTRACT_METHODS.includes(method), `Missing required method ${method}`)
  }

  const baseCaps = makeCapabilities({ checkin: true })
  const base = new PlatformContract({
    id: 'workbuddy-cn',
    displayName: 'WorkBuddy CN',
    creditUnit: 'credits',
    capabilities: baseCaps
  })
  baseCaps.checkin = false
  assert.equal(base.id, 'workbuddy-cn')
  assert.equal(base.displayName, 'WorkBuddy CN')
  assert.equal(base.creditUnit, 'credits')
  assert.equal(base.capabilities.checkin, true)
  assert.deepEqual(base.info(), {
    id: 'workbuddy-cn',
    displayName: 'WorkBuddy CN',
    creditUnit: 'credits',
    capabilities: { ...makeCapabilities({ checkin: true }) }
  })
  assert.throws(() => base.classifyError(new Error('x')), /Not implemented/i)

  const validNoCheckin = makeMockPlatform({ id: 'mock-intl', capabilities: { checkin: false } })
  assert.deepEqual(validatePlatformContract(validNoCheckin), { valid: true, errors: [] })
  assert.equal(assertPlatformContract(validNoCheckin), validNoCheckin)

  const validWithCheckin = makeMockPlatform({ id: 'mock-cn', capabilities: { checkin: true } })
  assert.deepEqual(validatePlatformContract(validWithCheckin), { valid: true, errors: [] })

  for (const badInput of [null, undefined, 'str', 42, []]) {
    const res = validatePlatformContract(badInput)
    assert.equal(res.valid, false)
    assert.ok(res.errors.length > 0)
    assert.throws(() => assertPlatformContract(badInput), TypeError)
  }

  const invalidId = makeMockPlatform({ id: 'Bad_ID!' })
  assert.equal(validatePlatformContract(invalidId).valid, false)

  const missingDisplay = makeMockPlatform({ displayName: '   ' })
  assert.equal(validatePlatformContract(missingDisplay).valid, false)

  const missingUnit = makeMockPlatform({ creditUnit: '' })
  assert.equal(validatePlatformContract(missingUnit).valid, false)

  const badCap = makeMockPlatform({ capabilities: { streaming: 'yes' } })
  assert.equal(validatePlatformContract(badCap).valid, false)

  const missingCheckinMethod = makeMockPlatform({ capabilities: { checkin: true } })
  delete missingCheckinMethod.checkin
  const missingCheckinRes = validatePlatformContract(missingCheckinMethod)
  assert.equal(missingCheckinRes.valid, false)
  assert.ok(missingCheckinRes.errors.some((e) => e.includes('checkin')))

  const missingChat = makeMockPlatform()
  delete missingChat.chat
  assert.throws(() => assertPlatformContract(missingChat), (err) => err instanceof TypeError && err.message.includes('chat'))
})

test('platforms/registry supports isolated CRUD, replace semantics, ordering, and default registry helpers', () => {
  const registry = createPlatformRegistry()
  const p1 = makeMockPlatform({ id: 'plat-alpha', displayName: 'Alpha', creditUnit: 'credits' })
  const p2 = makeMockPlatform({ id: 'plat-beta', displayName: 'Beta', creditUnit: 'usd' })

  assert.throws(() => registry.register({ id: 'broken' }), TypeError)
  assert.equal(registry.has('plat-alpha'), false)
  assert.equal(registry.get('plat-alpha'), undefined)

  registry.register(p1)
  registry.register(p2)
  assert.equal(registry.has('plat-alpha'), true)
  assert.equal(registry.get('plat-alpha'), p1)
  assert.deepEqual(registry.list().map((p) => p.id), ['plat-alpha', 'plat-beta'])

  const listed = registry.list()
  listed.push(p1)
  assert.equal(registry.list().length, 2)

  assert.deepEqual(registry.listInfos().map((i) => i.id), ['plat-alpha', 'plat-beta'])

  assert.throws(() => registry.register(makeMockPlatform({ id: 'plat-alpha', displayName: 'Dup' })))

  const p1Updated = makeMockPlatform({ id: 'plat-alpha', displayName: 'Alpha v2' })
  registry.register(p1Updated, { replace: true })
  assert.equal(registry.get('plat-alpha'), p1Updated)
  assert.equal(registry.listInfos().find((i) => i.id === 'plat-alpha')?.displayName, 'Alpha v2')

  assert.equal(registry.unregister('plat-alpha'), true)
  assert.equal(registry.unregister('plat-alpha'), false)
  assert.equal(registry.has('plat-alpha'), false)
  assert.deepEqual(registry.list().map((p) => p.id), ['plat-beta'])

  const sharedId = 'test-shared-platform-1a'
  const sharedPlat = makeMockPlatform({ id: sharedId, displayName: 'Shared Mock' })
  try {
    registerPlatform(sharedPlat, { replace: true })
    assert.equal(hasPlatform(sharedId), true)
    assert.equal(getPlatform(sharedId), sharedPlat)
    assert.ok(listPlatforms().some((p) => p.id === sharedId))
    assert.ok(listPlatformInfos().some((i) => i.id === sharedId))
  } finally {
    unregisterPlatform(sharedId)
    assert.equal(hasPlatform(sharedId), false)
  }
})
