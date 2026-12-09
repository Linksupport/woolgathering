import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createLogger } from '#core/logger'
import { addAccount, getAccount, readAccountsState } from '#core/storage/accounts'
import {
  credentialsFilePath,
  hasCredential,
  readCredentialSecret,
  setCredential
} from '#core/storage/credentials'
import { platformDataDir } from '#core/storage/paths'
import { updateSettings } from '#core/storage/settings'
import {
  accountIdentity,
  accountStatus,
  authGeneration,
  awaitPendingRefreshes,
  beginLogin,
  bumpAuthGeneration,
  decorateAuthUrl,
  freshToken,
  LOGIN_TIMEOUT_MS,
  logoutAccount,
  pendingLogins,
  pendingRefreshCount,
  POLL_INTERVAL_MS,
  REFRESH_SKEW_MS,
  refreshAccount,
  resolveAccountId,
  TOKEN_HARD_EXPIRE_MS,
  TOKEN_SOFT_KEEPALIVE_MS
} from '#platforms/workbuddy/shared/auth'
import {
  CHECKIN_STATUS_PATH,
  checkinSupported,
  claimDailyCheckin,
  DAILY_CHECKIN_PATH,
  fetchCheckinStatus,
  fetchCredits,
  parseTimestampMs,
  USER_RESOURCE_PATH
} from '#platforms/workbuddy/shared/credits'
import { isEnabled, readPrefs, setEnabled } from '#platforms/workbuddy/shared/catalog/model-prefs'

const CN_CONFIG = {
  id: 'workbuddy-cn',
  platform: 'workbuddy',
  loginPlatform: 'workbuddy',
  endpoint: 'https://cn.example.invalid',
  apiDomain: 'www.workbuddy.cn',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
  version: '5.5.2',
  creditUnit: 'credits',
  capabilities: {
    login: true,
    checkin: true,
    freeProbe: true,
    hasBusy: true,
    streaming: true,
    nonStreaming: true,
    tools: true,
    vision: true,
    reasoning: true
  }
}

const INTL_CONFIG = {
  id: 'workbuddy-intl',
  platform: 'workbuddy-ai',
  loginPlatform: 'workbuddy-ai',
  endpoint: 'https://intl.example.invalid',
  apiDomain: 'www.workbuddy.ai',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
  version: '5.5.2',
  creditUnit: 'credits',
  capabilities: {
    login: true,
    checkin: false,
    freeProbe: false,
    hasBusy: false,
    streaming: true,
    nonStreaming: true,
    tools: true,
    vision: true,
    reasoning: true
  }
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig_${'a'.repeat(16)}`
}

async function withIsolatedEnv(fn) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const prevFetch = globalThis.fetch
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-auth-credits-'))
  const homePath = join(tempRoot, 'home')
  process.env.WOOLGATHERING_HOME = homePath
  try {
    return await fn({ tempRoot, homePath })
  } finally {
    await awaitPendingRefreshes().catch(() => {})
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('workbuddy/auth constants, resolveAccountId, authGeneration, and decorateAuthUrl', () => {
  assert.equal(TOKEN_SOFT_KEEPALIVE_MS, 10 * 60_000)
  assert.equal(TOKEN_HARD_EXPIRE_MS, 18 * 60_000)
  assert.equal(REFRESH_SKEW_MS, 24 * 3600_000)
  assert.equal(LOGIN_TIMEOUT_MS, 5 * 60_000)
  assert.equal(POLL_INTERVAL_MS, 1_500)

  assert.equal(resolveAccountId('  acc-1  '), 'acc-1')
  assert.equal(resolveAccountId({ id: ' acc-2 ' }), 'acc-2')
  assert.equal(resolveAccountId(null), '')
  assert.equal(accountIdentity('acc-1'), 'acc-1')
  assert.equal(accountIdentity('  '), undefined)

  const g0 = authGeneration('gen-test-acc')
  const g1 = bumpAuthGeneration('gen-test-acc')
  assert.equal(g1, g0 + 1)
  assert.equal(authGeneration('gen-test-acc'), g1)

  const decorated1 = decorateAuthUrl('https://cn.example.invalid/login', CN_CONFIG)
  const u1 = new URL(decorated1)
  assert.equal(u1.searchParams.get('version'), '5.5.2')
  assert.ok(u1.searchParams.get('loginSessionId'))

  const decorated2 = decorateAuthUrl('https://cn.example.invalid/login?state=abc', { version: '6.0.0' })
  const u2 = new URL(decorated2)
  assert.equal(u2.searchParams.get('state'), 'abc')
  assert.equal(u2.searchParams.get('version'), '6.0.0')
  assert.ok(u2.searchParams.get('loginSessionId'))
})

test('workbuddy/auth freshToken enforces <10m fresh, 10m-18m non-blocking soft refresh, and >18m/expired/missing-updatedAt hard sync', async () => {
  await withIsolatedEnv(async () => {
    const acc = addAccount({ platform: 'workbuddy-cn', label: 'Keepalive' })
    const initialAccess = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000), nickname: 'KeepUser' })
    const initialRefresh = 'opaque_refresh_secret_11111111'
    const rotatedAccess1 = makeFakeJwt({ exp: Math.floor((Date.now() + 7200_000) / 1000), nickname: 'KeepUser' })
    const rotatedAccess2 = makeFakeJwt({ exp: Math.floor((Date.now() + 10800_000) / 1000), nickname: 'KeepUser' })
    const rotatedAccess3 = makeFakeJwt({ exp: Math.floor((Date.now() + 14400_000) / 1000), nickname: 'KeepUser' })

    setCredential(acc.id, {
      accessToken: initialAccess,
      refreshToken: initialRefresh,
      expiresAt: Date.now() + 3600_000,
      refreshExpiresAt: Date.now() + 7 * 24 * 3600_000,
      domain: 'www.workbuddy.cn'
    })
    const storedAt = readCredentialSecret(acc.id).updatedAt
    assert.ok(storedAt > 0)

    let refreshCalls = 0
    globalThis.fetch = async () => {
      refreshCalls += 1
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: rotatedAccess1, refreshToken: 'opaque_refresh_secret_22222222', expiresIn: 7200 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    // 1. < 10m: fresh token returns immediately with 0 HTTP calls
    const freshRes = await freshToken(acc.id, CN_CONFIG, { now: storedAt + 5 * 60_000 })
    assert.equal(freshRes, initialAccess)
    assert.equal(refreshCalls, 0)

    // 2. 10m-18m: soft-expired returns current token BEFORE upstream refresh resolves, then updates updatedAt
    const deferred = createDeferred()
    let capturedHeaders = null
    globalThis.fetch = async (url, init) => {
      refreshCalls += 1
      capturedHeaders = init.headers
      assert.ok(String(url).endsWith('/v2/plugin/auth/token/refresh'))
      return deferred.promise
    }

    let softResolved = false
    const softPromise = freshToken(acc.id, CN_CONFIG, { now: storedAt + 12 * 60_000 }).then((tok) => {
      softResolved = true
      return tok
    })
    const softTok = await softPromise
    assert.equal(softResolved, true)
    assert.equal(softTok, initialAccess)
    assert.equal(refreshCalls, 1)
    assert.ok(pendingRefreshCount() >= 1)

    // backgroundRefresh: false does not start another refresh
    const noBg = await freshToken(acc.id, CN_CONFIG, {
      now: storedAt + 12 * 60_000,
      backgroundRefresh: false
    })
    assert.equal(noBg, initialAccess)
    assert.equal(refreshCalls, 1)

    deferred.resolve(new Response(JSON.stringify({
      code: 0,
      data: {
        accessToken: rotatedAccess1,
        refreshToken: 'opaque_refresh_secret_22222222',
        expiresIn: 7200,
        refreshExpiresIn: 86400
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    await awaitPendingRefreshes()
    assert.equal(pendingRefreshCount(), 0)
    assert.equal(capturedHeaders['X-Refresh-Token'], initialRefresh)
    assert.equal(capturedHeaders['X-Auth-Refresh-Source'], 'ide-main')
    assert.equal(readCredentialSecret(acc.id).accessToken, rotatedAccess1)
    assert.ok(readCredentialSecret(acc.id).updatedAt >= storedAt)

    // 3. > 18m: hard-expired awaits single-flight refresh before returning rotated token
    const afterSoftAt = readCredentialSecret(acc.id).updatedAt
    const hardDeferred = createDeferred()
    globalThis.fetch = async () => {
      refreshCalls += 1
      return hardDeferred.promise
    }

    let hardResolved = false
    const hardPromise = freshToken(acc.id, CN_CONFIG, { now: afterSoftAt + 19 * 60_000 }).then((tok) => {
      hardResolved = true
      return tok
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(hardResolved, false, 'Hard-expired freshToken must await refresh before resolving')

    hardDeferred.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: rotatedAccess2, refreshToken: 'opaque_refresh_secret_33333333', expiresIn: 7200 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    assert.equal(await hardPromise, rotatedAccess2)
    assert.equal(refreshCalls, 2)

    // 4. Custom settings.refresh.tokenKeepaliveIntervalMs is respected
    updateSettings({ refresh: { tokenKeepaliveIntervalMs: 120_000 } })
    const afterHardAt = readCredentialSecret(acc.id).updatedAt
    globalThis.fetch = async () => {
      refreshCalls += 1
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: rotatedAccess3, expiresIn: 7200 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const softBySetting = await freshToken(acc.id, CN_CONFIG, { now: afterHardAt + 150_000 })
    assert.equal(softBySetting, rotatedAccess2)
    await awaitPendingRefreshes()
    assert.equal(refreshCalls, 3)
    assert.equal(readCredentialSecret(acc.id).accessToken, rotatedAccess3)

    // 5. Missing updatedAt (0) triggers hard sync refresh
    const rawStore = JSON.parse(readFileSync(credentialsFilePath(), 'utf8'))
    rawStore.credentials[acc.id].updatedAt = 0
    writeFileSync(credentialsFilePath(), JSON.stringify(rawStore), 'utf8')
    const missingUpdatedTok = await freshToken(acc.id, CN_CONFIG, { now: Date.now() })
    assert.equal(missingUpdatedTok, rotatedAccess3)
    assert.equal(refreshCalls, 4)

    // 6. Expired expiresAt triggers hard sync refresh even if updatedAt is recent
    const recentAt = readCredentialSecret(acc.id).updatedAt
    setCredential(acc.id, {
      accessToken: rotatedAccess2,
      refreshToken: 'opaque_refresh_secret_33333333',
      expiresAt: recentAt + 1000,
      domain: 'www.workbuddy.cn'
    })
    const expiredRes = await freshToken(acc.id, CN_CONFIG, { now: readCredentialSecret(acc.id).expiresAt + 5 })
    assert.equal(expiredRes, rotatedAccess3)
    assert.equal(refreshCalls, 5)
  })
})

test('workbuddy/auth single-flight refreshAccount, lazy skip, and generation/home drift cancellation on logoutAccount', async () => {
  await withIsolatedEnv(async ({ tempRoot }) => {
    const acc1 = addAccount({ platform: 'workbuddy-cn', label: 'Primary' })
    const acc2 = addAccount({ platform: 'workbuddy-cn', label: 'Secondary' })
    const logs = []
    const logger = createLogger({ prefix: '[auth-test]', level: 'info', sink: (e) => logs.push(e) })

    const tok1 = makeFakeJwt({ exp: Math.floor((Date.now() + 72 * 3600_000) / 1000) })
    const nextTok = makeFakeJwt({ exp: Math.floor((Date.now() + 96 * 3600_000) / 1000) })
    setCredential(acc1.id, {
      accessToken: tok1,
      refreshToken: 'refresh_single_flight_secret_1234',
      expiresAt: Date.now() + 72 * 3600_000,
      domain: 'www.workbuddy.cn'
    })
    setCredential(acc2.id, {
      accessToken: tok1,
      refreshToken: 'refresh_acc2_secret_123456',
      expiresAt: Date.now() + 72 * 3600_000
    })

    // Lazy refresh skips when far from expiry (> REFRESH_SKEW_MS)
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls += 1
      return new Response('{}', { status: 500 })
    }
    const lazyRes = await refreshAccount(acc1.id, CN_CONFIG, { logger })
    assert.equal(lazyRes.refreshed, false)
    assert.equal(fetchCalls, 0)

    // Concurrent calls share single-flight HTTP call
    const flightDeferred = createDeferred()
    globalThis.fetch = async () => {
      fetchCalls += 1
      return flightDeferred.promise
    }
    const p1 = refreshAccount(acc1.id, CN_CONFIG, { force: true, logger })
    const p2 = refreshAccount(acc1.id, CN_CONFIG, { rotate: true, logger })
    const p3 = freshToken(acc1.id, CN_CONFIG, { now: Date.now() + 30 * 60_000, logger })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(fetchCalls, 1)

    flightDeferred.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: nextTok, refreshToken: 'refresh_rotated_secret_9999', expiresIn: 7200 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const [r1, r2, t3] = await Promise.all([p1, p2, p3])
    assert.deepEqual(r1, { refreshed: true })
    assert.deepEqual(r2, { refreshed: true })
    assert.equal(t3, nextTok)
    assert.equal(fetchCalls, 1)

    // Generation bump via logoutAccount prevents stale in-flight refresh writeback
    const logoutDeferred = createDeferred()
    globalThis.fetch = async () => {
      fetchCalls += 1
      return logoutDeferred.promise
    }
    const staleRefresh = refreshAccount(acc1.id, CN_CONFIG, { force: true, logger })
    await new Promise((r) => setTimeout(r, 15))

    const prefsDir = platformDataDir('workbuddy')
    setEnabled('workbuddy-cn', ['glm-5.3'], true, { dir: prefsDir })
    const lo1 = await logoutAccount(acc1.id, CN_CONFIG, { dataDir: prefsDir, logger })
    assert.equal(lo1.loggedOut, true)
    assert.equal(hasCredential(acc1.id), false)
    // acc2 still has credentials, so platform model-prefs must NOT be marked logged out yet
    assert.equal(readPrefs('workbuddy-cn', { dir: prefsDir }).loggedOut, false)

    logoutDeferred.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'zombie_token_should_not_persist', refreshToken: 'zombie_refresh', expiresIn: 7200 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const staleOutcome = await staleRefresh
    assert.equal(staleOutcome.refreshed, false)
    assert.equal(hasCredential(acc1.id), false)

    // Logging out the last credentialed account marks platform prefs logged out
    await logoutAccount(acc2.id, CN_CONFIG, { dataDir: prefsDir, logger })
    assert.equal(readPrefs('workbuddy-cn', { dir: prefsDir }).loggedOut, true)
    assert.equal(isEnabled(readPrefs('workbuddy-cn', { dir: prefsDir }), 'glm-5.3'), false)

    // $WOOLGATHERING_HOME drift prevents writing to a switched home
    setCredential(acc2.id, {
      accessToken: nextTok,
      refreshToken: 'refresh_drift_secret_1234',
      expiresAt: Date.now() + 7200_000
    })
    const driftDeferred = createDeferred()
    globalThis.fetch = async () => driftDeferred.promise
    const driftPromise = refreshAccount(acc2.id, CN_CONFIG, { force: true, logger })
    await new Promise((r) => setTimeout(r, 15))

    const otherHome = join(tempRoot, 'other-home')
    process.env.WOOLGATHERING_HOME = otherHome
    driftDeferred.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'cross_home_leak_token', refreshToken: 'cross_home_leak_ref', expiresIn: 7200 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const driftOutcome = await driftPromise
    assert.equal(driftOutcome.refreshed, false)
    assert.equal(hasCredential(acc2.id), false)

    // Verify no secret leaked into logger sink
    const joinedLogs = logs.map((l) => l.message).join('\n')
    assert.equal(joinedLogs.includes(tok1), false)
    assert.equal(joinedLogs.includes(nextTok), false)
    assert.equal(joinedLogs.includes('refresh_single_flight_secret_1234'), false)
    assert.equal(joinedLogs.includes('refresh_rotated_secret_9999'), false)
  })
})

test('workbuddy/auth beginLogin handles 11217 polling, separates credentials from accounts, and respects cancellation/dedup', async () => {
  await withIsolatedEnv(async () => {
    const acc = addAccount({ platform: 'workbuddy-cn', label: 'Login Flow' })
    const prefsDir = platformDataDir('workbuddy')
    setEnabled('workbuddy-cn', ['glm-5.3'], true, { dir: prefsDir })

    const logs = []
    const logger = createLogger({ prefix: '[login-test]', level: 'info', sink: (e) => logs.push(e) })
    const issuedJwt = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000), nickname: 'TokenNick' })
    const issuedRefresh = 'login_refresh_token_secret_123456'

    let tokenPolls = 0
    let stateCalls = 0
    let openedUrl = ''

    globalThis.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/v2/plugin/auth/state')) {
        stateCalls += 1
        return new Response(JSON.stringify({
          code: 0,
          data: { state: 'st-xyz', authUrl: 'https://cn.example.invalid/oauth?from=plugin' }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('/v2/plugin/auth/token')) {
        tokenPolls += 1
        if (tokenPolls < 2) {
          return new Response(JSON.stringify({ code: 11217, msg: 'pending' }), { status: 200 })
        }
        return new Response(JSON.stringify({
          code: 0,
          data: {
            accessToken: issuedJwt,
            refreshToken: issuedRefresh,
            expiresIn: 3600,
            refreshExpiresIn: 86400,
            domain: 'www.workbuddy.cn'
          }
        }), { status: 200 })
      }
      if (target.includes('/v2/plugin/login/account')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            uid: 'uid-9001',
            nickname: 'Alice',
            type: 'pro',
            enterpriseId: 'ent-42'
          }
        }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${target}`)
    }

    await assert.rejects(() => beginLogin('', CN_CONFIG))

    let onSuccessCalled = false
    const loginRes = await beginLogin(acc.id, CN_CONFIG, {
      pollIntervalMs: 5,
      loginTimeoutMs: 5_000,
      dataDir: prefsDir,
      logger,
      openInBrowser: (url) => {
        openedUrl = url
        return true
      },
      onSuccess: () => {
        onSuccessCalled = true
      }
    })
    assert.equal(loginRes.started, true)
    assert.equal(loginRes.pending, false)
    assert.match(loginRes.url, /version=5\.5\.2/)
    assert.match(loginRes.url, /loginSessionId=/)
    assert.equal(openedUrl, loginRes.url)

    // Duplicate call while pending reuses existing pending entry
    const dupRes = await beginLogin(acc.id, CN_CONFIG)
    assert.equal(dupRes.started, false)
    assert.equal(dupRes.pending, true)
    assert.equal(dupRes.url, loginRes.url)
    assert.equal(stateCalls, 1)

    const outcome = await loginRes.done
    assert.equal(outcome.ok, true)
    assert.equal(outcome.accountId, acc.id)
    assert.equal(outcome.uid, 'uid-9001')
    assert.equal(outcome.nickname, 'Alice')
    assert.equal(outcome.refreshable, true)
    assert.equal(onSuccessCalled, true)
    assert.equal(pendingLogins.has(acc.id), false)
    assert.ok(tokenPolls >= 2)

    // Credentials saved in credentials.json, NOT in accounts.json
    const secret = readCredentialSecret(acc.id)
    assert.equal(secret.accessToken, issuedJwt)
    assert.equal(secret.refreshToken, issuedRefresh)
    assert.equal(secret.domain, 'www.workbuddy.cn')
    assert.ok(secret.expiresAt > Date.now())
    assert.ok(secret.refreshExpiresAt > Date.now())

    const updatedAcc = getAccount(acc.id)
    assert.equal(updatedAcc.uid, 'uid-9001')
    assert.equal(updatedAcc.nickname, 'Alice')
    assert.equal(updatedAcc.accountType, 'pro')
    assert.equal(updatedAcc.meta.enterpriseId, 'ent-42')
    const rawAccounts = JSON.stringify(readAccountsState())
    assert.equal(rawAccounts.includes(issuedJwt), false)
    assert.equal(rawAccounts.includes(issuedRefresh), false)

    // accountStatus never emits raw tokens
    const status = accountStatus(acc.id, CN_CONFIG)
    assert.equal(status.loggedIn, true)
    assert.equal(status.expired, false)
    assert.equal(status.refreshable, true)
    assert.equal(status.nickname, 'Alice')
    assert.equal(status.uid, 'uid-9001')
    assert.equal(status.pending, false)
    assert.equal(JSON.stringify(status).includes(issuedJwt), false)
    assert.equal(JSON.stringify(status).includes(issuedRefresh), false)

    // Cancelled in-flight login poll does not write credentials
    const accCancel = addAccount({ platform: 'workbuddy-cn', label: 'Cancel Login' })
    const pollGate = createDeferred()
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v2/plugin/auth/state')) {
        return new Response(JSON.stringify({ code: 0, data: { state: 'st-cancel', authUrl: 'https://cn.example.invalid/oauth' } }), { status: 200 })
      }
      if (String(url).includes('/v2/plugin/auth/token')) {
        return pollGate.promise
      }
      return new Response('{}', { status: 500 })
    }
    const cancelRun = await beginLogin(accCancel.id, CN_CONFIG, { open: false, pollIntervalMs: 5, logger })
    await logoutAccount(accCancel.id, CN_CONFIG, { dataDir: prefsDir, logger })
    pollGate.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'cancelled_tok_123456', refreshToken: 'cancelled_ref_123456', expiresIn: 3600 }
    }), { status: 200 }))
    const cancelOutcome = await cancelRun.done
    assert.equal(cancelOutcome.ok, false)
    assert.equal(cancelOutcome.cancelled, true)
    assert.equal(hasCredential(accCancel.id), false)

    // Non-11217 HTTP failure resolves done with { ok: false, reason }
    const accFail = addAccount({ platform: 'workbuddy-cn', label: 'Fail Login' })
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v2/plugin/auth/state')) {
        return new Response(JSON.stringify({ code: 0, data: { state: 'st-fail', authUrl: 'https://cn.example.invalid/oauth' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 50001, msg: 'login denied' }), { status: 500 })
    }
    const failRun = await beginLogin(accFail.id, CN_CONFIG, { open: false, pollIntervalMs: 5, logger })
    const failOutcome = await failRun.done
    assert.equal(failOutcome.ok, false)
    assert.ok(failOutcome.reason.length > 0)

    const allLogs = logs.map((l) => l.message).join('\n')
    assert.equal(allLogs.includes(issuedJwt), false)
    assert.equal(allLogs.includes(issuedRefresh), false)
  })
})

test('workbuddy/credits enforces CycleCapacityRemain priority, timestamp parsing, 401 retry, and INTL checkin gating', async () => {
  assert.equal(USER_RESOURCE_PATH, '/v2/billing/meter/get-user-resource')
  assert.equal(CHECKIN_STATUS_PATH, '/v2/billing/meter/checkin-activity-status')
  assert.equal(DAILY_CHECKIN_PATH, '/v2/billing/meter/daily-checkin')

  assert.equal(checkinSupported(CN_CONFIG), true)
  assert.equal(checkinSupported(INTL_CONFIG), false)

  assert.equal(parseTimestampMs(1765000000000), 1765000000000)
  assert.ok(Number.isFinite(parseTimestampMs('2026-12-07 12:00:00')))
  assert.equal(parseTimestampMs('2026-12-07 12:00:00 UTC+8'), Date.parse('2026-12-07T12:00:00+08:00'))
  assert.equal(parseTimestampMs('2026-12-07 12:00:00 GMT+08:00'), Date.parse('2026-12-07T12:00:00+08:00'))
  assert.equal(parseTimestampMs('2026-12-07T04:00:00Z'), Date.parse('2026-12-07T04:00:00Z'))
  assert.equal(parseTimestampMs('not-a-date'), undefined)
  assert.equal(parseTimestampMs(''), undefined)

  await withIsolatedEnv(async () => {
    const cnAcc = addAccount({ platform: 'workbuddy-cn', label: 'Credits CN' })
    const intlAcc = addAccount({ platform: 'workbuddy-intl', label: 'Credits INTL' })
    const freshTok = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000) })
    const rotatedTok = makeFakeJwt({ exp: Math.floor((Date.now() + 7200_000) / 1000) })

    setCredential(cnAcc.id, {
      accessToken: freshTok,
      refreshToken: 'credits_refresh_secret_1234',
      expiresAt: Date.now() + 3600_000,
      domain: 'www.workbuddy.cn'
    })
    setCredential(intlAcc.id, {
      accessToken: freshTok,
      refreshToken: 'intl_refresh_secret_1234',
      expiresAt: Date.now() + 3600_000,
      domain: 'www.workbuddy.ai'
    })

    // 1. CycleCapacityRemain: 0 and "0" must NOT fall back to CapacityRemain
    const urls = []
    globalThis.fetch = async (url) => {
      urls.push(String(url))
      return new Response(JSON.stringify({
        code: 0,
        data: {
          PackageList: [
            {
              PackageName: 'Exhausted Cycle Numeric 0',
              Status: 1,
              CycleCapacityRemain: 0,
              CapacityRemain: 500,
              CycleCapacitySize: 100,
              CapacitySize: 500,
              ExpiredTime: '2099-12-31 23:59:59 UTC+8',
              grantSource: 'monthly'
            },
            {
              PackageName: 'Exhausted Cycle Precise String 0',
              Status: 1,
              CycleCapacityRemainPrecise: '0',
              CapacityRemainPrecise: '999.99',
              CycleCapacitySizePrecise: '50',
              ExpiredTime: '2099-12-31T23:59:59Z',
              grantSource: 'monthly'
            },
            {
              PackageName: 'Fallback Daily Grant',
              Status: 1,
              CapacityRemainPrecise: '12.345',
              CapacitySize: 20,
              ExpiredTime: '2099-12-31 23:59:59 GMT+08:00',
              grantSource: 'daily-checkin'
            },
            {
              PackageName: 'Precise Cycle Override',
              Status: 1,
              CycleCapacityRemain: 1,
              CycleCapacityRemainPrecise: '5.5',
              CycleCapacitySize: 10,
              ExpiredTime: '2099-12-31 23:59:59',
              grantSource: 'daily-bonus'
            },
            {
              PackageName: 'Expired By Time',
              Status: 1,
              CapacityRemain: 888,
              ExpiredTime: '2020-01-01 00:00:00 UTC+8',
              grantSource: 'promo'
            },
            {
              PackageName: 'Inactive Status 3',
              Status: 3,
              CapacityRemain: 777,
              ExpiredTime: '2099-12-31 23:59:59 UTC+8',
              grantSource: 'promo'
            },
            {
              PackageName: 'Deduction Ended',
              Status: 1,
              CapacityRemain: 666,
              ExpiredTime: '2099-12-31 23:59:59 UTC+8',
              DeductionEndTime: Date.now() - 10_000,
              grantSource: 'promo'
            }
          ]
        }
      }), { status: 200 })
    }

    const res = await fetchCredits(cnAcc.id, CN_CONFIG)
    assert.equal(res.supported, true)
    assert.equal(res.ok, true)
    assert.equal(res.unit, 'credits')
    assert.equal(res.remaining, 17.85)
    assert.equal(res.total, 17.85)
    assert.equal(res.daily, 17.85)
    assert.equal(res.packages.length, 4)
    assert.equal(res.packages[0].remaining, 0)
    assert.equal(res.packages[1].remaining, 0)
    assert.equal(res.packages[2].remaining, 12.345)
    assert.equal(res.packages[3].remaining, 5.5)
    assert.equal(urls.some((u) => u.includes('/token/refresh')), false, 'Fresh token must not refresh on balance poll')

    // 2. INTL checkin gating: zero network calls
    let intlFetchCount = 0
    globalThis.fetch = async () => {
      intlFetchCount += 1
      return new Response('{}', { status: 500 })
    }
    assert.deepEqual(await fetchCheckinStatus(intlAcc.id, INTL_CONFIG), { supported: false })
    const intlClaim = await claimDailyCheckin(intlAcc.id, INTL_CONFIG)
    assert.equal(intlClaim.supported, false)
    assert.equal(intlClaim.claimed, false)
    assert.equal(intlFetchCount, 0)

    // 3. 401 forced-renewal retry once in postMeter (fetchCredits & fetchCheckinStatus)
    let meterAttempts = 0
    let refreshAttempts = 0
    let sawAuthOnRetry = ''
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target.endsWith('/v2/plugin/auth/token/refresh')) {
        refreshAttempts += 1
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: rotatedTok, expiresIn: 7200 }
        }), { status: 200 })
      }
      if (target.endsWith(USER_RESOURCE_PATH)) {
        meterAttempts += 1
        if (meterAttempts === 1) {
          return new Response(JSON.stringify({ code: 401, msg: 'unauthorized' }), { status: 401 })
        }
        sawAuthOnRetry = init.headers.Authorization
        return new Response(JSON.stringify({ code: 0, data: { PackageList: [] } }), { status: 200 })
      }
      if (target.endsWith(CHECKIN_STATUS_PATH)) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            active: true,
            todayCheckedIn: false,
            streakDays: 3,
            dailyCredit: 10,
            todayCredit: 10,
            weekProgress: 3,
            activityName: 'Daily',
            weekCheckinDays: [1, 2, 3]
          }
        }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${target}`)
    }

    const retriedCredits = await fetchCredits(cnAcc.id, CN_CONFIG)
    assert.equal(retriedCredits.ok, true)
    assert.equal(meterAttempts, 2)
    assert.equal(refreshAttempts, 1)
    assert.equal(sawAuthOnRetry, `Bearer ${rotatedTok}`)

    const statusRes = await fetchCheckinStatus(cnAcc.id, CN_CONFIG)
    assert.equal(statusRes.supported, true)
    assert.equal(statusRes.ok, true)
    assert.equal(statusRes.streakDays, 3)

    // 4. claimDailyCheckin: 401 retry, 10001/1001 already, 1002/1003 inactive, success bookkeeping
    let claimStep = 0
    globalThis.fetch = async (url) => {
      const target = String(url)
      if (target.endsWith('/v2/plugin/auth/token/refresh')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: freshTok, expiresIn: 7200 }
        }), { status: 200 })
      }
      if (target.endsWith(DAILY_CHECKIN_PATH)) {
        claimStep += 1
        if (claimStep === 1) return new Response('{}', { status: 401 })
        if (claimStep === 2) {
          return new Response(JSON.stringify({ code: 0, data: { credit: 15, streakDays: 4, isStreakDay: true } }), { status: 200 })
        }
        if (claimStep === 3) return new Response(JSON.stringify({ code: 10001, msg: 'already checked in' }), { status: 200 })
        if (claimStep === 4) return new Response(JSON.stringify({ code: 1001, msg: 'already' }), { status: 200 })
        if (claimStep === 5) return new Response(JSON.stringify({ code: 1002, msg: 'activity ended' }), { status: 200 })
        return new Response(JSON.stringify({ code: 1003, msg: 'inactive' }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${target}`)
    }

    const credBefore = readCredentialSecret(cnAcc.id)
    const claimed = await claimDailyCheckin(cnAcc.id, CN_CONFIG)
    assert.equal(claimed.supported, true)
    assert.equal(claimed.claimed, true)
    assert.equal(claimed.credit, 15)
    assert.equal(claimed.streakDays, 4)
    assert.equal(claimed.isStreakDay, true)
    assert.equal(claimStep, 2)

    // Bookkeeping updated in accounts.json without mutating credentials.json
    const accAfterClaim = getAccount(cnAcc.id)
    assert.ok(accAfterClaim.lastCheckinDay)
    assert.equal(accAfterClaim.meta?.lastCheckin?.claimed, true)
    const credAfterClaim = readCredentialSecret(cnAcc.id)
    assert.equal(credAfterClaim.accessToken, freshTok)
    assert.equal(credAfterClaim.refreshToken, credBefore.refreshToken)

    assert.equal((await claimDailyCheckin(cnAcc.id, CN_CONFIG)).already, true)
    assert.equal((await claimDailyCheckin(cnAcc.id, CN_CONFIG)).already, true)
    assert.equal((await claimDailyCheckin(cnAcc.id, CN_CONFIG)).inactive, true)
    assert.equal((await claimDailyCheckin(cnAcc.id, CN_CONFIG)).inactive, true)
  })
})

test('workbuddy/auth regression: refreshInFlight must isolate generation across logout/re-login and WOOLGATHERING_HOME switches', async () => {
  await withIsolatedEnv(async ({ tempRoot }) => {
    const acc = addAccount({ platform: 'workbuddy-cn', label: 'Race' })
    const tokOld = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000) })
    const tokRelogin = makeFakeJwt({ exp: Math.floor((Date.now() + 7200_000) / 1000) })
    const tokRefreshed = makeFakeJwt({ exp: Math.floor((Date.now() + 10800_000) / 1000) })

    setCredential(acc.id, {
      accessToken: tokOld,
      refreshToken: 'rt_old_12345678',
      expiresAt: Date.now() + 3600_000
    })

    // 1. Pre-logout refresh in-flight -> logoutAccount -> re-login -> force refresh
    const staleGate = createDeferred()
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      if (calls === 1) {
        return staleGate.promise
      }
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: tokRefreshed, refreshToken: 'rt_new_12345678', expiresIn: 7200 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const oldRefresh = refreshAccount(acc.id, CN_CONFIG, { force: true })
    await new Promise((r) => setTimeout(r, 15))
    await logoutAccount(acc.id, CN_CONFIG)
    setCredential(acc.id, {
      accessToken: tokRelogin,
      refreshToken: 'rt_relogin_12345678',
      expiresAt: Date.now() + 7200_000
    })
    const newRefresh = refreshAccount(acc.id, CN_CONFIG, { force: true })

    staleGate.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'zombie_token_12345678', refreshToken: 'zombie_rt_12345678', expiresIn: 3600 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const [oldOutcome, newOutcome] = await Promise.all([oldRefresh, newRefresh])
    assert.equal(oldOutcome.refreshed, false)
    assert.deepEqual(newOutcome, { refreshed: true })
    assert.equal(readCredentialSecret(acc.id).accessToken, tokRefreshed)

    // 2. Soft-refresh in homeA -> switch WOOLGATHERING_HOME to homeB with same account ID -> refresh in homeB
    const homeA = join(tempRoot, 'home-a')
    const homeB = join(tempRoot, 'home-b')
    process.env.WOOLGATHERING_HOME = homeA
    const accA = addAccount({ platform: 'workbuddy-cn', label: 'A' })
    setCredential(accA.id, { accessToken: tokOld, refreshToken: 'rt_a_12345678', expiresAt: Date.now() + 3600_000 })
    const homeASecret = readCredentialSecret(accA.id)

    process.env.WOOLGATHERING_HOME = homeB
    const accB = addAccount({ platform: 'workbuddy-cn', label: 'B' })
    assert.equal(accA.id, accB.id)
    setCredential(accB.id, { accessToken: tokRelogin, refreshToken: 'rt_b_12345678', expiresAt: Date.now() + 3600_000 })

    process.env.WOOLGATHERING_HOME = homeA
    const homeAGate = createDeferred()
    let homeCalls = 0
    globalThis.fetch = async () => {
      homeCalls += 1
      if (homeCalls === 1) return homeAGate.promise
      return new Response(JSON.stringify({
        code: 0,
        data: { accessToken: tokRefreshed, refreshToken: 'rt_b_rotated_1234', expiresIn: 7200 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const tokA = await freshToken(accA.id, CN_CONFIG, { now: homeASecret.updatedAt + 12 * 60_000 })
    assert.equal(tokA, tokOld)

    process.env.WOOLGATHERING_HOME = homeB
    const homeBRefresh = refreshAccount(accB.id, CN_CONFIG, { force: true })
    homeAGate.resolve(new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'homeA_stale_12345678', refreshToken: 'homeA_stale_rt', expiresIn: 3600 }
    }), { status: 200, headers: { 'content-type': 'application/json' } }))

    const homeBOutcome = await homeBRefresh
    await awaitPendingRefreshes()
    assert.deepEqual(homeBOutcome, { refreshed: true })
    assert.equal(readCredentialSecret(accB.id).accessToken, tokRefreshed)
    process.env.WOOLGATHERING_HOME = homeA
    assert.equal(readCredentialSecret(accA.id).accessToken, tokOld)
  })
})
