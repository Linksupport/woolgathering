import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  clampCooldownUntil,
  computeAffinityKey,
  createCreditPool,
  createSessionAffinity,
  parseModelTarget,
  selectAccount
} from '#core/pool/index'
import { createLogger } from '#core/logger'
import { addAccount } from '#core/storage/accounts'
import { setCredential } from '#core/storage/credentials'
import { runCli } from '../src/cli.js'

test('pool/affinity: deterministic keys, stable sessionId on same account, fresh sessionId on failover, TTL & LRU', () => {
  let clock = 1_000_000
  const affinity = createSessionAffinity({ ttlMs: 30_000, maxEntries: 2, now: () => clock })

  const k1 = computeAffinityKey({
    apiKeyId: 'key-1',
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { role: 'user', content: 'Follow up' }
    ]
  })
  const k1SameTurn2 = computeAffinityKey({
    apiKeyId: 'key-1',
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' }
    ]
  })
  const k2DifferentKey = computeAffinityKey({
    apiKeyId: 'key-2',
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' }
    ]
  })
  assert.equal(k1, k1SameTurn2, 'same conversation produces identical affinity key')
  assert.notEqual(k1, k2DifferentKey, 'different apiKeyId isolates affinity key')

  const first = affinity.bind(k1, 'acc-1')
  const same = affinity.bind(k1, 'acc-1')
  assert.equal(same.sessionId, first.sessionId, 're-binding same account preserves sessionId for prompt cache')

  const switched = affinity.bind(k1, 'acc-2')
  assert.equal(switched.accountId, 'acc-2')
  assert.notEqual(switched.sessionId, first.sessionId, 'switching account mints a fresh sessionId')

  // LRU eviction when exceeding maxEntries=2
  affinity.bind('k-a', 'acc-1')
  affinity.bind('k-b', 'acc-1')
  assert.equal(affinity.get(k1), undefined, 'oldest entry evicted by LRU')
  assert.ok(affinity.get('k-a'))
  assert.ok(affinity.get('k-b'))

  // TTL expiry
  clock += 31_000
  assert.equal(affinity.get('k-a'), undefined, 'expired binding is dropped')
  assert.equal(affinity.size, 0)

  // Account invalidation
  affinity.bind('k-c', 'acc-9')
  affinity.bind('k-d', 'acc-8')
  assert.equal(affinity.invalidateAccount('acc-9'), 1)
  assert.equal(affinity.get('k-c'), undefined)
  assert.ok(affinity.get('k-d'))
})

test('pool/failover: cooldown clamping, model prefix parsing, sticky/balance/cooldown/model-denial selection', () => {
  const now = 10_000_000
  assert.equal(clampCooldownUntil(undefined, now), now + DEFAULT_COOLDOWN_MS)
  assert.equal(clampCooldownUntil(now - 5000, now), now + DEFAULT_COOLDOWN_MS)
  assert.equal(clampCooldownUntil(now + 120_000, now), now + 120_000)
  assert.equal(clampCooldownUntil(now + 999 * 3600_000, now), now + MAX_COOLDOWN_MS)

  const platforms = new Set(['workbuddy-cn', 'workbuddy-intl'])
  assert.deepEqual(parseModelTarget('glm-5.3', platforms), { platformId: undefined, modelId: 'glm-5.3' })
  assert.deepEqual(parseModelTarget('workbuddy-cn/glm-5.3', platforms), { platformId: 'workbuddy-cn', modelId: 'glm-5.3' })
  assert.deepEqual(parseModelTarget('vendor/custom-model', platforms), { platformId: undefined, modelId: 'vendor/custom-model' })

  const candidates = [
    { id: 'cn-1', platform: 'workbuddy-cn', unit: 'credits', groupKey: 'workbuddy-cn/credits', enabled: true, loggedIn: true, ok: true, remaining: 500, daily: 100, exhausted: false, cooldownUntil: 0 },
    { id: 'cn-2', platform: 'workbuddy-cn', unit: 'credits', groupKey: 'workbuddy-cn/credits', enabled: true, loggedIn: true, ok: true, remaining: 1800, daily: 100, exhausted: false, cooldownUntil: 0 },
    { id: 'cn-3', platform: 'workbuddy-cn', unit: 'credits', groupKey: 'workbuddy-cn/credits', enabled: true, loggedIn: true, ok: true, remaining: 0, daily: 0, exhausted: false, cooldownUntil: 0 },
    { id: 'cn-4', platform: 'workbuddy-cn', unit: 'credits', groupKey: 'workbuddy-cn/credits', enabled: true, loggedIn: true, ok: false, remaining: 0, daily: 0, exhausted: false, cooldownUntil: 0 },
    { id: 'cn-out', platform: 'workbuddy-cn', unit: 'credits', groupKey: 'workbuddy-cn/credits', enabled: true, loggedIn: false, ok: false, remaining: 9999, daily: 0, exhausted: false, cooldownUntil: 0 }
  ]

  // Sticky preferred wins even with lower balance
  const sticky = selectAccount(candidates, { now, preferredAccountId: 'cn-1' })
  assert.equal(sticky?.account.id, 'cn-1')
  assert.equal(sticky?.reason, 'sticky')

  // Without preferred, picks highest funded balance (skips zero-balance cn-3 and logged-out cn-out)
  const highest = selectAccount(candidates, { now })
  assert.equal(highest?.account.id, 'cn-2')
  assert.equal(highest?.reason, 'highest-balance')

  // Model denial skips cn-2 and picks cn-1
  const filtered = selectAccount(candidates, {
    now,
    modelId: 'pro-model',
    isModelDenied: (accId, modelId) => accId === 'cn-2' && modelId === 'pro-model'
  })
  assert.equal(filtered?.account.id, 'cn-1')

  // When all funded accounts are tried, Tier 2 fallback picks logged-in unknown-balance account (cn-4)
  const fallback = selectAccount(candidates, { now, tried: new Set(['cn-1', 'cn-2']) })
  assert.equal(fallback?.account.id, 'cn-4')
  assert.equal(fallback?.reason, 'fallback-unknown')

  // autoSwitch: false blocks failover after any tried failure or away from preferred
  assert.equal(selectAccount(candidates, { now, tried: new Set(['cn-1']), autoSwitch: false }), undefined)
  const coolingCandidates = candidates.map((c) => c.id === 'cn-1' ? { ...c, cooldownUntil: now + 60_000 } : c)
  assert.equal(selectAccount(coolingCandidates, { now, preferredAccountId: 'cn-1', autoSwitch: false }), undefined)
  // With autoSwitch: true, skips cooling cn-1 -> picks cn-2; after cooldown expires -> returns to cn-1
  assert.equal(selectAccount(coolingCandidates, { now, preferredAccountId: 'cn-1', autoSwitch: true })?.account.id, 'cn-2')
  assert.equal(selectAccount(coolingCandidates, { now: now + 60_000, preferredAccountId: 'cn-1', autoSwitch: true })?.account.id, 'cn-1')
})

test('pool/credit-pool: grouping by platform/unit, failure isolation, single-flight TTL, and unit mismatch warning', async () => {
  let clock = 5_000_000
  const calls = { cn1: 0, cn2: 0, intl1: 0, or1: 0, intlCheckin: 0 }
  const logs = []
  const logger = createLogger({ prefix: '[pool-test]', sink: (e) => logs.push(e) })

  const accounts = [
    { id: 'cn-1', platform: 'workbuddy-cn', label: '主号', enabled: true },
    { id: 'cn-2', platform: 'workbuddy-cn', label: '故障号', enabled: true },
    { id: 'cn-3', platform: 'workbuddy-cn', label: '未登录号', enabled: true },
    { id: 'intl-1', platform: 'workbuddy-intl', label: '国际号', enabled: true },
    { id: 'or-1', platform: 'openrouter', label: '美金号', enabled: true }
  ]
  const creds = new Set(['cn-1', 'cn-2', 'intl-1', 'or-1'])

  const platforms = {
    'workbuddy-cn': {
      id: 'workbuddy-cn',
      creditUnit: 'credits',
      capabilities: { credits: true, checkin: true },
      async getCredits(acc) {
        if (acc.id === 'cn-1') {
          calls.cn1 += 1
          return {
            ok: true,
            remaining: 1200.5,
            daily: 100,
            unit: 'credits',
            packages: [
              { unit: 'credits', remaining: 1100.5 },
              { unit: 'tokens', remaining: 100 }
            ]
          }
        }
        calls.cn2 += 1
        throw new Error('HTTP 401 unauthorized')
      },
      async getCheckinStatus(acc) {
        if (acc.id === 'cn-1') {
          return { supported: true, ok: true, active: true, todayCheckedIn: true, streakDays: 12, dailyCredit: 100, todayCredit: 100, weekProgress: [true] }
        }
        return { supported: true, ok: false, reason: 'HTTP 401' }
      }
    },
    'workbuddy-intl': {
      id: 'workbuddy-intl',
      creditUnit: 'credits',
      capabilities: { credits: true, checkin: false },
      async getCredits() {
        calls.intl1 += 1
        return { ok: true, remaining: 500, daily: 0, unit: 'credits', packages: [{ unit: 'credits', remaining: 500 }] }
      },
      async getCheckinStatus() {
        calls.intlCheckin += 1
        return { supported: false }
      }
    },
    openrouter: {
      id: 'openrouter',
      creditUnit: 'usd',
      capabilities: { credits: true, checkin: false },
      async getCredits() {
        calls.or1 += 1
        return { ok: true, remaining: 25.75, daily: 0, unit: 'usd', packages: [{ unit: 'usd', remaining: 25.75 }] }
      }
    }
  }

  const pool = createCreditPool({
    getPlatform: (id) => platforms[id],
    listAccounts: () => accounts,
    hasCredential: (id) => creds.has(id),
    readSettings: () => ({ failover: { autoSwitch: true }, refresh: { balanceIntervalMs: 60_000 } }),
    logger,
    now: () => clock,
    autoCheckin: false
  })

  // Concurrent refreshes deduplicate into single-flight
  const [snap1, snap2] = await Promise.all([pool.refresh(), pool.refresh()])
  assert.equal(calls.cn1, 1, 'single-flight merges concurrent refreshes')
  assert.equal(calls.cn2, 1)
  assert.equal(calls.intl1, 1)
  assert.equal(calls.or1, 1)
  assert.equal(calls.intlCheckin, 0, 'platform with checkin=false must never call getCheckinStatus')

  // Verify separate groups & never summed across platforms or units
  // cn-1 has mixed package units (credits + tokens), so it is isolated in mixedAccounts and excluded from group.total
  assert.deepEqual(Object.keys(snap1.groups).sort(), ['openrouter/usd', 'workbuddy-cn/credits', 'workbuddy-intl/credits'])
  assert.equal(snap1.groups['workbuddy-cn/credits'].total, 0, 'mixed-unit account must not pollute pure group.total')
  assert.equal(snap1.groups['workbuddy-cn/credits'].mixedUnits, true, 'mixed package units flagged')
  assert.equal(snap1.groups['workbuddy-cn/credits'].mixedAccounts.length, 1)
  assert.equal(snap1.groups['workbuddy-cn/credits'].mixedAccounts[0].id, 'cn-1')
  assert.deepEqual(snap1.groups['workbuddy-cn/credits'].mixedAccounts[0].units.sort(), ['credits', 'tokens'])
  assert.equal(snap1.groups['workbuddy-intl/credits'].total, 500)
  assert.equal(snap1.groups['openrouter/usd'].total, 25.75)

  const cn2Snap = snap1.groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-2')
  const cn3Snap = snap1.groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-3')
  const intlSnap = snap1.groups['workbuddy-intl/credits'].accounts[0]
  assert.equal(cn2Snap.status, 'error')
  assert.match(cn2Snap.reason, /401/)
  assert.equal(cn3Snap.status, 'logged_out')
  assert.deepEqual(intlSnap.checkin, { supported: false })
  assert.ok(logs.some((e) => e.message.includes('多种额度单位')), 'mixed units logged warning')

  // Within TTL (60s), refresh() returns cached snapshot without network calls
  clock += 30_000
  await pool.refresh()
  assert.equal(calls.cn1, 1, 'within TTL reuses snapshot')

  // force: true bypasses TTL
  await pool.refresh({ force: true })
  assert.equal(calls.cn1, 2, 'force refresh hits upstream')
  assert.equal(snap2.updatedAt, 5_000_000)
})

test('pool/credit-pool: auto check-in refreshes balances immediately, records failure reasons, and clears exhaustion', async () => {
  let clock = 8_000_000
  let cn1Balance = 0
  let checkinCalledForIntl = false

  const accounts = [
    { id: 'cn-1', platform: 'workbuddy-cn', label: '耗尽号', enabled: true },
    { id: 'cn-2', platform: 'workbuddy-cn', label: '失败号', enabled: true },
    { id: 'intl-1', platform: 'workbuddy-intl', label: '国际号', enabled: true }
  ]

  const platforms = {
    'workbuddy-cn': {
      id: 'workbuddy-cn',
      creditUnit: 'credits',
      capabilities: { credits: true, checkin: true },
      async getCredits(acc) {
        if (acc.id === 'cn-1') return { ok: true, remaining: cn1Balance, daily: cn1Balance, unit: 'credits' }
        return { ok: true, remaining: 400, daily: 50, unit: 'credits' }
      },
      async getCheckinStatus(acc) {
        return { supported: true, ok: true, active: true, todayCheckedIn: acc.id === 'cn-1' && cn1Balance > 0, streakDays: 5, dailyCredit: 100, todayCredit: 100 }
      },
      async checkin(acc) {
        if (acc.id === 'cn-1') {
          cn1Balance = 100
          return { claimed: true, credit: 100, streakDays: 5 }
        }
        return { claimed: false, reason: 'HTTP 401 令牌已失效' }
      }
    },
    'workbuddy-intl': {
      id: 'workbuddy-intl',
      creditUnit: 'credits',
      capabilities: { credits: true, checkin: false },
      async getCredits() {
        return { ok: true, remaining: 300, daily: 0, unit: 'credits' }
      },
      async checkin() {
        checkinCalledForIntl = true
        return { supported: false }
      }
    }
  }

  const pool = createCreditPool({
    getPlatform: (id) => platforms[id],
    listAccounts: () => accounts,
    hasCredential: () => true,
    readSettings: () => ({ failover: { autoSwitch: true }, refresh: { balanceIntervalMs: 60_000 } }),
    logger: createLogger({ prefix: '[checkin-test]', sink: () => {} }),
    now: () => clock,
    autoCheckin: false
  })

  await pool.refresh({ force: true })
  pool.markExhausted('cn-1', '14018')
  assert.equal(pool.snapshot().groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-1').status, 'exhausted')

  // Run auto check-in: cn-1 claims +100 and auto-refreshes pool, clearing exhausted; cn-2 failure reason preserved; intl skipped
  const outcomes = await pool.runAutoCheckin('午夜')
  assert.equal(checkinCalledForIntl, false, 'international platform never called for check-in')
  assert.equal(outcomes.length, 2)
  assert.equal(outcomes[0].result, 'claimed')
  assert.equal(outcomes[1].result, 'failed')
  assert.match(outcomes[1].reason, /401/)

  const after = pool.snapshot()
  const cn1After = after.groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-1')
  const cn2After = after.groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-2')
  assert.equal(cn1After.remaining, 100, 'balance refreshed immediately after check-in')
  assert.equal(cn1After.exhausted, false, 'exhausted cleared automatically when remaining > 0')
  assert.equal(cn1After.status, 'ready')
  assert.equal(cn1After.checkin.lastClaimResult, 'claimed')
  assert.equal(cn2After.checkin.lastClaimResult, 'failed')
  assert.match(cn2After.checkin.lastClaimReason, /401/)

  // Verify switch history, cooldown expiry, model denial, and affinity pickAccount
  const key = computeAffinityKey({ apiKeyId: 'k1', model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
  const firstPick = pool.pickAccount({ affinityKey: key, groupKey: 'workbuddy-cn/credits', modelId: 'glm-5.3' })
  assert.equal(firstPick.account.id, 'cn-2', 'picks highest balance (400 > 100)')
  assert.ok(firstPick.sessionId)

  pool.setCooldown('cn-2', clock + 120_000, '6004')
  const secondPick = pool.pickForFailover(new Set(['cn-2']), { affinityKey: key, groupKey: 'workbuddy-cn/credits', modelId: 'glm-5.3' })
  assert.equal(secondPick.account.id, 'cn-1')
  assert.notEqual(secondPick.sessionId, firstPick.sessionId, 'failover mints fresh sessionId')

  pool.recordSwitch({ from: 'cn-2', to: 'cn-1', model: 'glm-5.3', code: 'RATE_WINDOW_EXCEEDED', reason: '6004' })
  assert.equal(pool.snapshot().lastSwitch.to, 'cn-1')
  assert.equal(pool.snapshot().history.length, 1)

  // Start & stop timers cleanly without leaving event loop pinned
  pool.start()
  pool.stop()
})

test('cli pool & checkin --all render grouped balances, hide intl checkin, and redact tokens', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'wg-pool-cli-'))
  const prevHome = process.env.WOOLGATHERING_HOME
  const originalFetch = globalThis.fetch
  const secretToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwb29sLWNsaSIsImV4cCI6NDEwMjQ0NDgwMH0.secret_sig_999888777'

  try {
    process.env.WOOLGATHERING_HOME = tempHome
    const cnAcc = addAccount({ platform: 'workbuddy-cn', label: '国内主号' })
    const intlAcc = addAccount({ platform: 'workbuddy-intl', label: '海外号' })
    setCredential(cnAcc.id, { accessToken: secretToken, expiresAt: Date.now() + 3600_000 })
    setCredential(intlAcc.id, { accessToken: secretToken, expiresAt: Date.now() + 3600_000 })

    globalThis.fetch = async (url) => {
      const target = String(url)
      if (target.includes('workbuddy.cn') && target.includes('/get-user-resource')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [{
                  PackageName: '每日包',
                  CapacityUnit: 'credits',
                  Status: 0,
                  CycleCapacityRemainPrecise: '888.5',
                  AccountAttributes: [{ Key: 'grantSource', Value: 'daily_checkin' }]
                }]
              }
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('workbuddy.ai') && target.includes('/get-user-resource')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [{
                  PackageName: 'IntlPack',
                  CapacityUnit: 'credits',
                  Status: 0,
                  CycleCapacityRemainPrecise: '250'
                }]
              }
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('/checkin-activity-status')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { active: true, today_checked_in: true, streak_days: 9, daily_credit: 100, today_credit: 100, week_progress: [true] }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('/daily-checkin')) {
        return new Response(JSON.stringify({
          code: 10001,
          msg: '今天已签到，请明天再来'
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected fetch: ${target}`)
    }

    const stdout = []
    const stderr = []
    const code = await runCli(['pool'], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      logger: createLogger({ prefix: '[cli-pool-test]', sink: () => {} })
    })
    assert.equal(code, 0, stderr.join('\n'))
    const joined = stdout.join('\n')
    assert.match(joined, /\[workbuddy-cn\/credits\] 总计=888\.5 credits/)
    assert.match(joined, /\[workbuddy-intl\/credits\] 总计=250 credits/)
    assert.match(joined, /签到=已签到\(连续9天\)/)
    const intlLine = stdout.find((line) => line.includes(intlAcc.id))
    assert.ok(intlLine && !intlLine.includes('签到='), 'international account line must not show check-in state')
    assert.ok(!joined.includes(secretToken), 'CLI pool output must never leak token')

    // JSON mode + stable schema contract for Stage 4 Web UI
    const jsonOut = []
    const jsonCode = await runCli(['pool', '--json'], {
      stdout: (line) => jsonOut.push(line),
      stderr: () => {},
      logger: createLogger({ prefix: '[cli-pool-json]', sink: () => {} })
    })
    assert.equal(jsonCode, 0)
    const parsed = JSON.parse(jsonOut.join('\n'))
    assert.equal(typeof parsed.updatedAt, 'number')
    assert.equal(typeof parsed.ttlMs, 'number')
    assert.equal(typeof parsed.autoSwitch, 'boolean')
    assert.ok(parsed.groups && typeof parsed.groups === 'object')
    assert.ok(Array.isArray(parsed.history))
    for (const [key, group] of Object.entries(parsed.groups)) {
      assert.match(key, /^[a-z0-9-]+\/[a-z0-9_-]+$/)
      assert.equal(typeof group.platform, 'string')
      assert.equal(typeof group.unit, 'string')
      assert.equal(typeof group.total, 'number')
      assert.equal(typeof group.daily, 'number')
      assert.equal(typeof group.mixedUnits, 'boolean')
      assert.ok(Array.isArray(group.mixedAccounts))
      assert.equal(typeof group.accountCount, 'number')
      assert.equal(typeof group.readyCount, 'number')
      assert.ok(Array.isArray(group.accounts))
      for (const acc of group.accounts) {
        assert.equal(typeof acc.id, 'string')
        assert.equal(typeof acc.status, 'string')
        assert.equal(typeof acc.remaining, 'number')
        assert.equal(typeof acc.checkin?.supported, 'boolean')
        assert.equal('accessToken' in acc, false)
        assert.equal('refreshToken' in acc, false)
      }
    }
    assert.equal(parsed.groups['workbuddy-cn/credits'].total, 888.5)
    assert.equal(parsed.groups['workbuddy-intl/credits'].total, 250)
    assert.equal(parsed.groups['workbuddy-intl/credits'].accounts[0].checkin.supported, false)

    // Batch checkin --all
    const checkinOut = []
    const checkinCode = await runCli(['checkin', '--all'], {
      stdout: (line) => checkinOut.push(line),
      stderr: () => {},
      logger: createLogger({ prefix: '[cli-checkin-all]', sink: () => {} })
    })
    assert.equal(checkinCode, 0)
    const checkinText = checkinOut.join('\n')
    assert.match(checkinText, /今日已签到/)
    assert.match(checkinText, /刷新后分组汇总/)
    assert.ok(!checkinText.includes(intlAcc.id + '):'), 'intl skipped by batch checkin')
  } finally {
    globalThis.fetch = originalFetch
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
