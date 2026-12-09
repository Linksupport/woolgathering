import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  entryFromMeta,
  fetchModelEntries,
  isAdvertisableId,
  isCatalogModelId,
  keepModel,
  mergeEntries,
  parseModelsFromConfig,
  withConsistentEfforts
} from '#platforms/workbuddy/shared/catalog/catalog'
import { readCatalogCache, writeCatalogCache } from '#platforms/workbuddy/shared/catalog/catalog-cache'
import {
  AVAILABILITY_TTL_MS,
  availabilitySummary,
  classifyProbe,
  deadModelIds,
  probeBody,
  probeModel,
  readAvailability,
  runSweep,
  SWEEP_MIN_INTERVAL_MS,
  sweepDue,
  unusableModelIds,
  writeAvailability
} from '#platforms/workbuddy/shared/catalog/availability'
import { fetchBusyLevels, invalidateBusy } from '#platforms/workbuddy/shared/catalog/busy'
import {
  clearLoggedOut,
  isEnabled,
  markLoggedOut,
  readPrefs,
  setEnabled
} from '#platforms/workbuddy/shared/catalog/model-prefs'
import {
  applyOfficialList,
  readOfficialList,
  writeOfficialList
} from '#platforms/workbuddy/shared/catalog/official-list'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

async function withIsolatedCatalogEnv(fn) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const prevFetch = globalThis.fetch
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-catalog-test-'))
  const dir = join(tempRoot, 'catalog-dir')
  process.env.WOOLGATHERING_HOME = join(tempRoot, 'home')
  try {
    return await fn({ tempRoot, dir })
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

const CN_REGION = {
  id: 'workbuddy-cn',
  endpoint: 'https://cn.example.invalid',
  apiDomain: 'www.workbuddy.cn',
  userAgent: 'WorkBuddyTest/1.0',
  freeProbe: true,
  hasBusy: true,
  chatRoutes: [
    {
      endpoint: 'https://cn-chat.example.invalid',
      apiDomain: 'www.workbuddy.cn',
      productCode: 'workbuddy',
      ideName: 'WorkBuddy',
      ideVersion: '1.0.0',
      userAgent: 'WorkBuddyTest/1.0'
    }
  ]
}

const INTL_REGION = {
  id: 'workbuddy-intl',
  endpoint: 'https://intl.example.invalid',
  apiDomain: 'www.codebuddy.ai',
  userAgent: 'WorkBuddyTest/1.0',
  freeProbe: false,
  hasBusy: false,
  chatRoutes: [
    {
      endpoint: 'https://intl-chat.example.invalid',
      apiDomain: 'www.codebuddy.ai',
      productCode: 'workbuddy',
      ideName: 'WorkBuddy',
      ideVersion: '1.0.0',
      userAgent: 'WorkBuddyTest/1.0'
    }
  ]
}

test('workbuddy/catalog parses, merges, normalizes efforts, and calls freshToken once per fetchModelEntries', async () => {
  assert.equal(isCatalogModelId('glm-5.3'), true)
  assert.equal(isCatalogModelId('auto'), false)
  assert.equal(isCatalogModelId('default'), false)
  assert.equal(isCatalogModelId(''), false)

  assert.equal(isAdvertisableId('glm-5.3'), true)
  assert.equal(isAdvertisableId('auto'), false)
  assert.equal(isAdvertisableId('default-model'), false)
  assert.equal(isAdvertisableId('fast-model'), false)
  assert.equal(isAdvertisableId('deep-model'), false)

  assert.equal(keepModel({ id: 'auto', official: true }), false)
  assert.equal(keepModel({ id: 'default-model', preset: true, official: true }), false)
  assert.equal(keepModel({ id: 'glm-5.3', official: true }), true)
  assert.equal(keepModel({ id: 'hy3', credits: '1.0x' }), true)
  assert.equal(keepModel({ id: 'hy3' }), false)

  const loneEffort = entryFromMeta('glm-5.2', {
    name: 'GLM 5.2',
    maxInputTokens: 128000,
    maxOutputTokens: 16384,
    supportsImages: true,
    reasoning: { effort: 'medium' }
  })
  assert.equal(loneEffort.defaultEffort, 'medium')
  assert.deepEqual(loneEffort.efforts, { medium: 'medium' })
  assert.deepEqual(loneEffort.input, ['text', 'image'])
  assert.equal(loneEffort.contextWindow, 128000)

  const aligned = withConsistentEfforts(
    { id: 'glm-5.2', efforts: { high: 'high', xhigh: 'xhigh' }, defaultEffort: 'medium' },
    ['xhigh']
  )
  assert.equal(aligned.defaultEffort, 'xhigh')

  const dsEntry = entryFromMeta('deepseek-v4', { name: 'DeepSeek V4', requiredUserType: 'pro' })
  assert.equal(dsEntry.thinking, true)
  assert.equal(dsEntry.requiredUserType, 'pro')

  const merged = mergeEntries(
    [{ id: 'glm-5.2', name: '', input: ['text'], defaultEffort: 'medium', official: true }],
    [{ id: 'glm-5.2', name: 'GLM 5.2', credits: '0.7x', input: ['text', 'image'], efforts: { high: 'high', xhigh: 'xhigh' }, defaultEffort: 'high' }]
  )
  assert.equal(merged[0].name, 'GLM 5.2')
  assert.equal(merged[0].credits, '0.7x')
  assert.deepEqual(merged[0].input, ['text', 'image'])
  assert.equal(merged[0].defaultEffort, 'high')
  assert.equal(merged[0].official, true)

  const configEntries = parseModelsFromConfig({
    code: 0,
    data: {
      agents: [{ name: 'cli', models: ['glm-5.3', 'nes-fast', 'hunyuan-image-alpha', 'tiny-cls'] }],
      models: [
        { id: 'glm-5.3', name: 'GLM 5.3', credits: '0.69x', maxOutputTokens: 8192 },
        { id: 'nes-fast', name: 'NES', credits: '0.1x' },
        { id: 'hunyuan-image-alpha', name: 'HY Image', tags: ['text-to-image'] },
        { id: 'tiny-cls', name: 'Classifier', maxOutputTokens: 128 },
        { id: 'hy3', name: 'HY 3', credits: '1.0x', supportsImages: true }
      ],
      modelPromotions: [
        {
          enabled: true,
          priority: 10,
          modelIds: ['glm-5.3'],
          badge: { label: '半价', color: '#ff6600' },
          hover: { textZh: '限时五折' },
          discount: { discountedCredits: '0.35x' }
        }
      ]
    }
  })
  assert.deepEqual(configEntries.map((e) => e.id), ['glm-5.3', 'hy3'])
  assert.equal(configEntries[0].promotion?.label, '半价')

  await withIsolatedCatalogEnv(async () => {
    let tokenCalls = 0
    globalThis.fetch = async (url) => {
      if (String(url).includes('/console/enterprises/personal/models')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            agents: [{ name: 'cli', models: ['glm-5.2'] }],
            models: [{ id: 'glm-5.2', name: '', reasoning: { effort: 'medium' } }]
          }
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          models: [
            { id: 'glm-5.2', name: 'GLM 5.2', credits: '0.8x', reasoning: { supportedEfforts: ['high', 'xhigh'], defaultEffort: 'high' } }
          ]
        }
      }), { status: 200 })
    }

    const res = await fetchModelEntries(CN_REGION, {
      freshToken: async () => {
        tokenCalls += 1
        return 'tok-single'
      }
    })
    assert.equal(tokenCalls, 1)
    assert.equal(res.source, 'scoped')
    assert.equal(res.entries.length, 1)
    assert.equal(res.entries[0].defaultEffort, 'medium')
    assert.deepEqual(res.entries[0].efforts, { medium: 'medium', high: 'high', xhigh: 'xhigh' })
    assert.equal(res.entries[0].official, true)

    globalThis.fetch = async (url) => {
      if (String(url).includes('/console/enterprises/personal/models')) {
        return new Response('err', { status: 500 })
      }
      return new Response(JSON.stringify({
        code: 0,
        data: { models: [{ id: 'hy3', name: 'HY 3', credits: '1.0x' }] }
      }), { status: 200 })
    }
    const fallbackRes = await fetchModelEntries(INTL_REGION, { token: 'tok-intl' })
    assert.equal(fallbackRes.source, 'config')
    assert.deepEqual(fallbackRes.entries.map((e) => e.id), ['hy3'])

    const noLogin = await fetchModelEntries(CN_REGION, { freshToken: async () => '' })
    assert.equal(noLogin.source, 'none')
    assert.equal(noLogin.entries.length, 0)
    assert.ok(noLogin.reasons.some((r) => r.includes('未登录（workbuddy-cn）')))
    assert.equal(noLogin.reasons.some((r) => r.includes('/workbuddy login')), false)
  })
})

test('workbuddy/catalog-cache strips volatile fields, carries forward metadata, backs up .prev, and expires 7d entries', async () => {
  await withIsolatedCatalogEnv(({ dir }) => {
    const first = writeCatalogCache('workbuddy-cn', 'scoped', [
      {
        id: 'glm-5.3',
        name: 'GLM 5.3',
        credits: '0.69x',
        promotion: { label: '5折' },
        canDisableThinking: true,
        input: ['text', 'image'],
        efforts: { low: 'low', high: 'high' },
        defaultEffort: 'high'
      },
      {
        id: 'hy3',
        name: 'HY 3',
        input: ['text']
      }
    ], { dir })
    assert.equal(first.saved, true)
    assert.equal(first.total, 2)

    const second = writeCatalogCache('workbuddy-cn', 'config', [
      {
        id: 'glm-5.3',
        name: 'GLM 5.3',
        input: ['text'],
        efforts: {},
        descriptionZh: '旗舰模型'
      }
    ], { dir })
    assert.equal(second.saved, true)
    assert.equal(second.total, 2)

    const cached = readCatalogCache('workbuddy-cn', { dir })
    assert.ok(cached)
    const glm = cached.entries.find((e) => e.id === 'glm-5.3')
    assert.ok(glm)
    assert.equal('credits' in glm, false)
    assert.equal('promotion' in glm, false)
    assert.equal('canDisableThinking' in glm, false)
    assert.deepEqual(glm.input, ['text', 'image'])
    assert.deepEqual(glm.efforts, { low: 'low', high: 'high' })
    assert.equal(glm.descriptionZh, '旗舰模型')
    assert.ok(cached.entries.some((e) => e.id === 'hy3'))

    const prevRaw = JSON.parse(readFileSync(join(dir, 'catalog-workbuddy-cn.prev.json'), 'utf8'))
    assert.equal(prevRaw.version, 1)

    const now = Date.now()
    writeFileSync(join(dir, 'catalog-workbuddy-cn.json'), JSON.stringify({
      version: 1,
      savedAt: now,
      source: 'config',
      entries: [
        { id: 'auto', name: 'Auto', lastSeen: now },
        { id: 'default-model', name: 'Preset', preset: true, lastSeen: now },
        { id: 'expired-model', name: 'Old', lastSeen: now - (8 * 24 * 3600_000) },
        { id: 'alive-no-credits', name: 'Alive', credits: '99x', promotion: { label: 'old' }, canDisableThinking: true, lastSeen: now - 1000 }
      ]
    }), 'utf8')
    const filtered = readCatalogCache('workbuddy-cn', { dir })
    assert.deepEqual(filtered.entries.map((e) => e.id), ['alive-no-credits'])
    assert.equal('credits' in filtered.entries[0], false)
    assert.equal('promotion' in filtered.entries[0], false)
    assert.equal('canDisableThinking' in filtered.entries[0], false)
  })
})

test('workbuddy/availability probes CN vs INTL, classifies errors, isolates v2 accounts, migrates v1, and forwards options.dir', async () => {
  assert.equal(AVAILABILITY_TTL_MS, 12 * 3600_000)
  assert.equal(SWEEP_MIN_INTERVAL_MS, 24 * 3600_000)

  assert.deepEqual(probeBody(CN_REGION, 'glm-5.3'), { model: 'glm-5.3', messages: [], stream: true })
  assert.deepEqual(probeBody(INTL_REGION, 'kimi-k3'), {
    model: 'kimi-k3',
    messages: [{ role: 'system', content: '' }],
    stream: true,
    max_tokens: 1
  })

  assert.equal(classifyProbe(400, '{"code":11102,"msg":"model [glm-4.6] service info not found"}').state, 'dead')
  assert.equal(classifyProbe(400, '{"code":11102,"msg":"model [gpt-5.3-codex] is only available for authorized users"}').state, 'denied')
  assert.equal(classifyProbe(403, '{"code":11158,"msg":"is not allowed for user type [free]"}').state, 'denied')
  assert.equal(classifyProbe(400, '{"code":11133,"msg":"the request parameters were rejected by the model provider"}').state, 'ok')
  assert.equal(classifyProbe(400, '{"code":11151,"msg":"a message has empty content"}').state, 'ok')
  assert.equal(classifyProbe(429, '{"code":6020,"msg":"queue.waiting"}').state, 'busy')
  assert.equal(classifyProbe(400, '{"code":11128,"msg":"first message is not system"}').state, 'blocked')
  assert.equal(classifyProbe(401, 'unauthorized').state, 'auth')
  assert.equal(classifyProbe(502, 'bad gateway').state, 'down')
  assert.equal(classifyProbe(429, '{"code":14018,"msg":"credits exhausted"}').state, 'noquota')
  assert.equal(classifyProbe(429, '模型繁忙，请换模型或稍后重试').state, 'busy')
  assert.equal(classifyProbe(429, '{"code":6004,"msg":"exceeds frequency limit"}').state, 'throttled')
  assert.equal(classifyProbe(429, '{"msg":"bare rate limit"}').state, 'ok')

  await withIsolatedCatalogEnv(async ({ dir }) => {
    const noToken = await probeModel(CN_REGION, 'glm-5.3', { token: '' })
    assert.equal(noToken.state, 'auth')

    const noRoute = await probeModel({ ...CN_REGION, chatRoutes: [] }, 'glm-5.3', { token: 'tok' })
    assert.equal(noRoute.state, 'error')

    globalThis.fetch = async (url, init) => {
      const parsed = JSON.parse(init.body)
      if (parsed.model === 'dead-model') {
        return new Response('{"code":11102,"msg":"service info not found"}', { status: 400 })
      }
      if (parsed.model === 'denied-model') {
        return new Response('{"code":11158,"msg":"is not allowed for user type [free]"}', { status: 403 })
      }
      return new Response('', { status: 200 })
    }

    const okProbe = await probeModel(CN_REGION, 'glm-5.3', { token: 'tok' })
    assert.equal(okProbe.state, 'ok')

    const sweepA = await runSweep(CN_REGION, ['glm-5.3', 'dead-model', 'denied-model'], {
      dir,
      account: 'acc-a',
      token: 'tok',
      manual: true
    })
    assert.equal(sweepA.skipped, false)
    assert.equal(sweepA.results.length, 3)

    const skippedA = await runSweep(CN_REGION, ['glm-5.3'], {
      dir,
      account: 'acc-a',
      token: 'tok'
    })
    assert.equal(skippedA.skipped, true)
    assert.equal(skippedA.reason, 'interval')

    assert.equal(sweepDue('workbuddy-cn', SWEEP_MIN_INTERVAL_MS, Date.now(), 'acc-a', { dir }).due, false)
    assert.equal(sweepDue('workbuddy-cn', SWEEP_MIN_INTERVAL_MS, Date.now(), 'acc-b', { dir }).due, true)

    assert.equal(writeAvailability('workbuddy-cn', [{ id: 'glm-5.3', state: 'ok', at: Date.now() }], 'acc-b', { dir }), true)
    assert.equal(readAvailability('workbuddy-cn', 'acc-a', { dir }).models.size, 3)
    assert.equal(readAvailability('workbuddy-cn', 'acc-b', { dir }).models.size, 1)
    assert.equal(readAvailability('workbuddy-cn', 'acc-c', { dir }).models.size, 0)

    assert.deepEqual([...unusableModelIds('workbuddy-cn', Date.now(), 'acc-a', { dir })].sort(), ['dead-model', 'denied-model'])
    assert.deepEqual([...deadModelIds('workbuddy-cn', Date.now(), 'acc-a', { dir })], ['dead-model'])
    assert.deepEqual([...unusableModelIds('workbuddy-cn', Date.now(), 'acc-b', { dir })], [])

    const summaryA = availabilitySummary('workbuddy-cn', 'acc-a', { dir })
    assert.equal(summaryA.total, 3)
    assert.equal(summaryA.counts.dead, 1)
    assert.equal(summaryA.counts.denied, 1)
    assert.equal(summaryA.counts.ok, 1)

    const now = Date.now()
    writeFileSync(join(dir, 'availability-legacy.json'), JSON.stringify({
      version: 1,
      account: 'legacy-acc',
      savedAt: now,
      lastSweepAt: now,
      models: {
        'old-dead': { state: 'dead', detail: 'gone', at: now }
      }
    }), 'utf8')
    const legacyRead = readAvailability('legacy', 'legacy-acc', { dir })
    assert.equal(legacyRead.models.get('old-dead')?.state, 'dead')
    assert.equal(writeAvailability('legacy', [{ id: 'new-ok', state: 'ok', at: now }], 'new-acc', { dir }), true)
    assert.equal(readAvailability('legacy', 'legacy-acc', { dir }).models.get('old-dead')?.state, 'dead')
    assert.equal(readAvailability('legacy', 'new-acc', { dir }).models.get('new-ok')?.state, 'ok')
  })
})

test('workbuddy/busy caches 200 and 404 misses for 50s, handles hasBusy=false and network errors, and invalidates', async () => {
  await withIsolatedCatalogEnv(async () => {
    invalidateBusy('workbuddy-cn')
    invalidateBusy('workbuddy-intl')

    let fetchCount = 0
    globalThis.fetch = async () => {
      fetchCount += 1
      return new Response(JSON.stringify({
        data: [{ model: 'glm-5.3', busy_level: 'idle' }]
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const intlRes = await fetchBusyLevels(INTL_REGION, ['kimi-k3'], { token: 'tok' })
    assert.equal(intlRes.size, 0)
    assert.equal(fetchCount, 0)

    const noTokenRes = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: '' })
    assert.equal(noTokenRes.size, 0)
    assert.equal(fetchCount, 0)

    const first = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: 'tok' })
    assert.equal(first.get('glm-5.3'), 'idle')
    assert.equal(fetchCount, 1)

    const cached = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: 'tok' })
    assert.equal(cached.get('glm-5.3'), 'idle')
    assert.equal(fetchCount, 1)

    invalidateBusy('workbuddy-cn')
    globalThis.fetch = async () => {
      fetchCount += 1
      return new Response('Not Found', { status: 404 })
    }
    const miss1 = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: 'tok' })
    assert.equal(miss1.size, 0)
    assert.equal(fetchCount, 2)

    const miss2 = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: 'tok' })
    assert.equal(miss2.size, 0)
    assert.equal(fetchCount, 2)

    invalidateBusy('workbuddy-cn')
    globalThis.fetch = async () => {
      fetchCount += 1
      throw new Error('ECONNREFUSED')
    }
    const netErr = await fetchBusyLevels(CN_REGION, ['glm-5.3'], { token: 'tok' })
    assert.equal(netErr.size, 0)
    assert.equal(fetchCount, 3)
  })
})

test('workbuddy/model-prefs defaults off, preserves selections across logout, migrates v1, and forwards options.dir', async () => {
  await withIsolatedCatalogEnv(({ dir }) => {
    const emptyPrefs = readPrefs('workbuddy-cn', { dir })
    assert.equal(isEnabled(emptyPrefs, 'glm-5.3'), false)

    const enabledRes = setEnabled('workbuddy-cn', ['glm-5.3', 'hy3'], true, { dir })
    assert.equal(enabledRes.saved, true)
    assert.equal(enabledRes.on, 2)
    assert.equal(isEnabled(readPrefs('workbuddy-cn', { dir }), 'glm-5.3'), true)

    markLoggedOut('workbuddy-cn', { dir })
    const loggedOutPrefs = readPrefs('workbuddy-cn', { dir })
    assert.equal(loggedOutPrefs.loggedOut, true)
    assert.equal(isEnabled(loggedOutPrefs, 'glm-5.3'), false)
    assert.equal(loggedOutPrefs.enabled.has('glm-5.3'), true)

    clearLoggedOut('workbuddy-cn', { dir })
    assert.equal(isEnabled(readPrefs('workbuddy-cn', { dir }), 'glm-5.3'), true)

    markLoggedOut('workbuddy-cn', { dir })
    setEnabled('workbuddy-cn', ['hy3'], false, { dir })
    const afterSet = readPrefs('workbuddy-cn', { dir })
    assert.equal(afterSet.loggedOut, false)
    assert.equal(isEnabled(afterSet, 'glm-5.3'), true)
    assert.equal(isEnabled(afterSet, 'hy3'), false)

    setEnabled('workbuddy-cn', ['glm-5.3'], false, { dir, reset: true })
    assert.equal(isEnabled(readPrefs('workbuddy-cn', { dir }), 'glm-5.3'), false)

    writeFileSync(join(dir, 'enabled-v1.json'), JSON.stringify({
      version: 1,
      on: ['glm-5.3'],
      off: ['hy3'],
      loggedOut: false
    }), 'utf8')
    const migrated = readPrefs('v1', { dir })
    assert.equal(isEnabled(migrated, 'glm-5.3'), true)
    assert.equal(isEnabled(migrated, 'hy3'), false)
  })
})

test('workbuddy/official-list enriches without credits, filters presets/aliases, isolates v2 accounts, and migrates v1', async () => {
  await withIsolatedCatalogEnv(({ dir }) => {
    const wA = writeOfficialList('workbuddy-intl', [
      'bare-model',
      {
        id: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        descriptionZh: '编程模型',
        credits: '9.9x',
        maxInputTokens: 200000,
        maxOutputTokens: 32000,
        supportsImages: true,
        reasoning: { supportedEfforts: ['medium', 'high'], defaultEffort: 'high' }
      },
      'default-model',
      'auto'
    ], { dir, account: 'acc-a', from: 'console' })
    assert.equal(wA.saved, true)
    assert.ok(wA.count >= 2)

    const wB = writeOfficialList('workbuddy-intl', ['only-b'], { dir, account: 'acc-b' })
    assert.equal(wB.saved, true)

    const listA = readOfficialList('workbuddy-intl', 'acc-a', { dir })
    const listB = readOfficialList('workbuddy-intl', 'acc-b', { dir })
    assert.ok(listA)
    assert.ok(listB)
    assert.deepEqual(listB.ids, ['only-b'])
    assert.ok(listA.ids.includes('gpt-5.3-codex'))
    assert.equal(readOfficialList('workbuddy-intl', 'acc-c', { dir }), undefined)

    const clearedB = writeOfficialList('workbuddy-intl', [], { dir, account: 'acc-b' })
    assert.equal(clearedB.saved, true)
    assert.equal(readOfficialList('workbuddy-intl', 'acc-b', { dir }), undefined)
    assert.ok(readOfficialList('workbuddy-intl', 'acc-a', { dir })?.ids.includes('gpt-5.3-codex'))

    const applied = applyOfficialList([
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', input: ['text'], credits: '1.2x' },
      { id: 'unofficial-model', name: 'Unofficial', input: ['text'], official: true },
      { id: 'auto', name: 'Auto', input: ['text'] },
      { id: 'fast-model', name: 'Fast', input: ['text'] }
    ], listA)
    assert.equal(applied.entries.some((e) => e.id === 'auto' || e.id === 'fast-model' || e.id === 'default-model'), false)
    const codex = applied.entries.find((e) => e.id === 'gpt-5.3-codex')
    assert.equal(codex.official, true)
    assert.equal(codex.credits, '1.2x')
    assert.equal(codex.descriptionZh, '编程模型')
    assert.equal(codex.contextWindow, 200000)
    assert.deepEqual(codex.input, ['text', 'image'])
    const unofficial = applied.entries.find((e) => e.id === 'unofficial-model')
    assert.equal(unofficial.official, false)
    const bare = applied.entries.find((e) => e.id === 'bare-model')
    assert.equal(bare.official, true)
    assert.equal(bare.imported, true)

    writeFileSync(join(dir, 'official-legacy.json'), JSON.stringify({
      version: 1,
      account: 'legacy-acc',
      importedAt: 1765000000000,
      from: 'import',
      ids: ['hy3'],
      entries: []
    }), 'utf8')
    assert.deepEqual(readOfficialList('legacy', 'legacy-acc', { dir })?.ids, ['hy3'])
    writeOfficialList('legacy', ['glm-5.3'], { dir, account: 'other-acc' })
    assert.deepEqual(readOfficialList('legacy', 'legacy-acc', { dir })?.ids, ['hy3'])
    assert.deepEqual(readOfficialList('legacy', 'other-acc', { dir })?.ids, ['glm-5.3'])
  })
})

test('workbuddy/catalog static check: zero DSH_HOME or dsh-workbuddy references in storage and catalog', () => {
  const dirs = [
    join(ROOT_DIR, 'src', 'core', 'storage'),
    join(ROOT_DIR, 'src', 'platforms', 'workbuddy', 'shared', 'catalog')
  ]
  for (const d of dirs) {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      if (!statSync(full).isFile() || !name.endsWith('.js')) continue
      const text = readFileSync(full, 'utf8')
      assert.equal(/DSH_HOME|dsh-workbuddy|['"`~\\/]\.dsh\b/.test(text), false, `Forbidden DSH reference in ${full}`)
    }
  }
})
