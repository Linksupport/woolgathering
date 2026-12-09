import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createLogger } from '#core/logger'
import { createCreditPool } from '#core/pool/credit-pool'
import { addAccount, getAccount } from '#core/storage/accounts'
import { hasCredential, setCredential } from '#core/storage/credentials'
import { createGatewayServer } from '#gateway/server'
import {
  ADMIN_COOKIE_NAME,
  REQUIRED_XHR_HEADER,
  createWebHandler,
  isLoopbackHost,
  parseHostHeader,
  validateAdminRequest
} from '#web/index'

function withTempHome(fn) {
  const prev = process.env.WOOLGATHERING_HOME
  const dir = mkdtempSync(join(tmpdir(), 'wg-web-test-'))
  process.env.WOOLGATHERING_HOME = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.WOOLGATHERING_HOME
      else process.env.WOOLGATHERING_HOME = prev
      rmSync(dir, { recursive: true, force: true })
    })
}

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            // non-JSON response
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json
          })
        })
      }
    )
    req.on('error', reject)
    if (body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body))
    }
    req.end()
  })
}

function createMockPlatforms() {
  const balances = new Map()
  const checkinCalls = []
  const logoutCalls = []
  const loginControllers = new Map()

  const cnPlatform = {
    id: 'workbuddy-cn',
    displayName: 'WorkBuddy 国内版',
    creditUnit: 'credits',
    capabilities: { checkin: true, credits: true, freeProbe: true, hasBusy: true },
    async beginLogin(account, opts) {
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      loginControllers.set(account.id, {
        complete(secretToken = 'tok_secret_login_cn_999') {
          setCredential(account.id, {
            accessToken: secretToken,
            refreshToken: 'ref_secret_login_cn_999',
            expiresAt: Date.now() + 3600_000,
            domain: 'copilot.tencent.com'
          })
          balances.set(account.id, 1800)
          resolveDone({ ok: true, accountId: account.id })
        }
      })
      return {
        started: true,
        pending: true,
        url: `https://www.workbuddy.cn/login?mock=${encodeURIComponent(account.id)}&open=${opts?.open === true}`,
        done
      }
    },
    async logout(account) {
      logoutCalls.push(account.id)
    },
    async getCredits(account) {
      const rem = balances.get(account.id) ?? 500
      return { ok: true, remaining: rem, total: rem, daily: 200, unit: 'credits', packages: [] }
    },
    async getCheckinStatus() {
      return { supported: true, ok: true, active: true, todayCheckedIn: false, streakDays: 2, todayCredit: 100, dailyCredit: 100, weekProgress: [] }
    },
    async checkin(account) {
      checkinCalls.push(account.id)
      balances.set(account.id, (balances.get(account.id) ?? 500) + 100)
      return { supported: true, claimed: true, result: 'claimed', reason: '' }
    },
    async listModels() {
      return [{ id: 'glm-5.3', name: 'GLM-5.3' }]
    },
    async *chat(request) {
      yield { type: 'text-delta', text: `echo:${request.model}` }
      yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const intlPlatform = {
    id: 'workbuddy-intl',
    displayName: 'WorkBuddy 国际版',
    creditUnit: 'credits',
    capabilities: { checkin: false, credits: true, freeProbe: false, hasBusy: false },
    async beginLogin(account) {
      return {
        started: true,
        pending: true,
        url: `https://www.workbuddy.ai/login?mock=${encodeURIComponent(account.id)}`,
        done: new Promise(() => {})
      }
    },
    async logout(account) {
      logoutCalls.push(account.id)
    },
    async getCredits(account) {
      const rem = balances.get(account.id) ?? 300
      return { ok: true, remaining: rem, total: rem, daily: 0, unit: 'credits', packages: [] }
    },
    async checkin() {
      checkinCalls.push('FORBIDDEN_INTL_CHECKIN')
      throw new Error('workbuddy-intl must never be called for checkin')
    },
    async listModels() {
      return [{ id: 'glm-5.3', name: 'GLM-5.3' }]
    },
    async *chat(request) {
      yield { type: 'text-delta', text: `intl:${request.model}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const map = new Map([
    [cnPlatform.id, cnPlatform],
    [intlPlatform.id, intlPlatform]
  ])
  return {
    balances,
    checkinCalls,
    logoutCalls,
    loginControllers,
    getPlatform: (id) => map.get(id),
    listPlatforms: () => [...map.values()]
  }
}

test('web/security enforces Host, Origin, Sec-Fetch-Site, Admin Token, and cookie CSRF rules', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('evil.example.com'), false)

  assert.deepEqual(parseHostHeader('127.0.0.1:3399'), { hostname: '127.0.0.1', port: '3399' })
  assert.deepEqual(parseHostHeader('[::1]:3399'), { hostname: '[::1]', port: '3399' })
  assert.equal(parseHostHeader('bad host'), undefined)

  const token = 'a'.repeat(64)

  // Non-loopback Host (DNS rebinding) -> 403
  assert.equal(
    validateAdminRequest({ method: 'GET', headers: { host: 'evil.com:3399', 'x-admin-token': token } }, token).status,
    403
  )
  // Missing token -> 401
  assert.equal(
    validateAdminRequest({ method: 'GET', headers: { host: '127.0.0.1:3399' } }, token).status,
    401
  )
  // Cross-site Origin -> 403
  assert.equal(
    validateAdminRequest({ method: 'GET', headers: { host: '127.0.0.1:3399', origin: 'https://evil.com', 'x-admin-token': token } }, token).status,
    403
  )
  // Origin: null -> 403
  assert.equal(
    validateAdminRequest({ method: 'POST', headers: { host: '127.0.0.1:3399', origin: 'null', 'x-admin-token': token } }, token).status,
    403
  )
  // Cross-port loopback Origin -> 403
  assert.equal(
    validateAdminRequest({ method: 'POST', headers: { host: '127.0.0.1:3399', origin: 'http://127.0.0.1:9999', 'x-admin-token': token } }, token).status,
    403
  )
  // Cross-site Sec-Fetch-Site -> 403
  assert.equal(
    validateAdminRequest({ method: 'GET', headers: { host: '127.0.0.1:3399', 'sec-fetch-site': 'cross-site', 'x-admin-token': token } }, token).status,
    403
  )
  // Cookie-authenticated POST without Origin or X-Requested-With -> 403 CSRF
  assert.equal(
    validateAdminRequest({
      method: 'POST',
      headers: { host: '127.0.0.1:3399', cookie: `${ADMIN_COOKIE_NAME}=${token}` }
    }, token).code,
    'csrf_check_failed'
  )
  // Cookie-authenticated POST with X-Requested-With -> ok
  assert.equal(
    validateAdminRequest({
      method: 'POST',
      headers: {
        host: '127.0.0.1:3399',
        cookie: `${ADMIN_COOKIE_NAME}=${token}`,
        'x-requested-with': REQUIRED_XHR_HEADER
      }
    }, token).ok,
    true
  )
  // Explicit X-Admin-Token header on same loopback host -> ok
  assert.equal(
    validateAdminRequest({
      method: 'POST',
      headers: { host: '127.0.0.1:3399', 'x-admin-token': token }
    }, token).ok,
    true
  )
})

test('web/static serves native UI with HttpOnly SameSite=Strict cookie, strict CSP, and blocks bad Host or traversal', async () => {
  await withTempHome(async () => {
    const mocks = createMockPlatforms()
    const logger = createLogger({ level: 'silent' })
    const pool = createCreditPool({ getPlatform: mocks.getPlatform, logger, autoCheckin: false })
    const web = createWebHandler({
      pool,
      getPlatform: mocks.getPlatform,
      listPlatforms: mocks.listPlatforms,
      logger
    })
    const gateway = createGatewayServer({
      pool,
      getPlatform: mocks.getPlatform,
      listPlatforms: mocks.listPlatforms,
      port: 0,
      logger,
      extraHandler: web.handler
    })

    const { port } = await gateway.start()
    try {
      // Non-loopback Host blocked on static UI
      const badHost = await rawHttpRequest({
        port,
        path: '/',
        headers: { host: 'attacker.example:3399' }
      })
      assert.equal(badHost.status, 403)

      // Valid GET / sets HttpOnly SameSite=Strict cookie + CSP and never embeds adminToken
      const indexRes = await rawHttpRequest({
        port,
        path: '/',
        headers: { host: `127.0.0.1:${port}` }
      })
      assert.equal(indexRes.status, 200)
      assert.match(String(indexRes.headers['content-type']), /text\/html/)
      assert.match(String(indexRes.headers['content-security-policy']), /script-src 'self'/)
      assert.equal(indexRes.headers['x-frame-options'], 'DENY')
      assert.equal(indexRes.headers['x-content-type-options'], 'nosniff')
      const setCookie = String(indexRes.headers['set-cookie'] ?? '')
      assert.ok(setCookie.includes(`${ADMIN_COOKIE_NAME}=${web.adminToken}`))
      assert.ok(setCookie.includes('HttpOnly'))
      assert.ok(setCookie.includes('SameSite=Strict'))
      assert.equal(indexRes.text.includes(web.adminToken), false, 'Admin token must not be embedded in HTML body')

      // Static JS & CSS served cleanly
      const jsRes = await rawHttpRequest({ port, path: '/app.js', headers: { host: `127.0.0.1:${port}` } })
      assert.equal(jsRes.status, 200)
      assert.match(String(jsRes.headers['content-type']), /text\/javascript/)

      const cssRes = await rawHttpRequest({ port, path: '/styles.css', headers: { host: `127.0.0.1:${port}` } })
      assert.equal(cssRes.status, 200)
      assert.match(String(cssRes.headers['content-type']), /text\/css/)

      // Path traversal blocked (returns 404)
      const travRes = await rawHttpRequest({
        port,
        path: '/..%2f..%2fpackage.json',
        headers: { host: `127.0.0.1:${port}` }
      })
      assert.equal(travRes.status, 404)
    } finally {
      await gateway.stop()
    }
  })
})

test('web/admin-api end-to-end: add+login, pool, checkin (CN vs Intl), delete wipes creds, key->gateway call, settings guard, zero token leak', async () => {
  await withTempHome(async () => {
    const mocks = createMockPlatforms()
    const logger = createLogger({ level: 'silent' })
    const pool = createCreditPool({ getPlatform: mocks.getPlatform, logger, autoCheckin: false })
    const web = createWebHandler({
      pool,
      getPlatform: mocks.getPlatform,
      listPlatforms: mocks.listPlatforms,
      logger
    })
    const gateway = createGatewayServer({
      pool,
      getPlatform: mocks.getPlatform,
      listPlatforms: mocks.listPlatforms,
      port: 0,
      logger,
      extraHandler: web.handler
    })

    const { port } = await gateway.start()
    try {
      // Obtain session cookie from GET / just like a real browser
      const landing = await rawHttpRequest({ port, path: '/', headers: { host: `127.0.0.1:${port}` } })
      assert.equal(landing.status, 200)
      const cookiePair = String(landing.headers['set-cookie']).split(';')[0]
      const browserHeaders = {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        cookie: cookiePair,
        'x-requested-with': REQUIRED_XHR_HEADER,
        'content-type': 'application/json'
      }

      // Unauthenticated request rejected with 401
      const unauth = await rawHttpRequest({
        port,
        path: '/admin/api/pool',
        headers: { host: `127.0.0.1:${port}` }
      })
      assert.equal(unauth.status, 401)

      // 1. Add CN account & start login
      const addCn = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/admin/api/accounts',
        headers: browserHeaders,
        body: { platform: 'workbuddy-cn', label: '主力国内号', startLogin: true }
      })
      assert.equal(addCn.status, 201)
      const cnId = addCn.json.account.id
      assert.equal(addCn.json.login.pending, true)
      assert.match(addCn.json.login.url, /^https:\/\/www\.workbuddy\.cn\/login/)

      // Simulate completing browser OAuth login -> triggers pool refresh
      mocks.loginControllers.get(cnId).complete('tok_super_secret_cn_xyz')
      await new Promise((r) => setTimeout(r, 30))

      // Add Intl account (logged in manually)
      const intlAcc = addAccount({ platform: 'workbuddy-intl', label: '海外号' })
      setCredential(intlAcc.id, {
        accessToken: 'tok_super_secret_intl_xyz',
        refreshToken: 'ref_super_secret_intl_xyz',
        expiresAt: Date.now() + 3600_000,
        domain: 'www.workbuddy.ai'
      })

      // 2. Refresh pool & verify strict grouping + zero token leakage
      const poolRes = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/admin/api/pool/refresh',
        headers: browserHeaders
      })
      assert.equal(poolRes.status, 200)
      assert.equal(poolRes.json.pool.groups['workbuddy-cn/credits'].total, 1800)
      assert.equal(poolRes.json.pool.groups['workbuddy-intl/credits'].total, 300)
      assert.equal(poolRes.text.includes('tok_super_secret'), false)
      assert.equal(poolRes.text.includes('ref_super_secret'), false)

      // 3. Check-in: CN succeeds and refreshes balance (+100); Intl returns supported: false without calling upstream
      const ciCn = await rawHttpRequest({
        port,
        method: 'POST',
        path: `/admin/api/accounts/${encodeURIComponent(cnId)}/checkin`,
        headers: browserHeaders
      })
      assert.equal(ciCn.status, 200)
      assert.equal(ciCn.json.outcome.claimed, true)
      assert.equal(ciCn.json.pool.groups['workbuddy-cn/credits'].total, 1900)

      const ciIntl = await rawHttpRequest({
        port,
        method: 'POST',
        path: `/admin/api/accounts/${encodeURIComponent(intlAcc.id)}/checkin`,
        headers: browserHeaders
      })
      assert.equal(ciIntl.status, 200)
      assert.equal(ciIntl.json.outcome.supported, false)
      assert.deepEqual(mocks.checkinCalls, [cnId])

      // 4. GET /admin/api/accounts returns merged view without leaking secrets
      const accList = await rawHttpRequest({
        port,
        path: '/admin/api/accounts',
        headers: browserHeaders
      })
      assert.equal(accList.status, 200)
      assert.equal(accList.json.accounts.length, 2)
      assert.equal(accList.text.includes('tok_super_secret'), false)
      assert.equal(accList.text.includes('ref_super_secret'), false)
      const intlView = accList.json.accounts.find((a) => a.id === intlAcc.id)
      assert.equal(intlView.checkin.supported, false)

      // 5. Create API Key -> verify keyHash hidden -> call OpenAI /v1/chat/completions on SAME port
      const createKeyRes = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/admin/api/keys',
        headers: browserHeaders,
        body: { name: 'WebUI-Test', rateLimitRpm: 60 }
      })
      assert.equal(createKeyRes.status, 201)
      const plaintextKey = createKeyRes.json.plaintextKey
      const keyId = createKeyRes.json.key.id
      assert.match(plaintextKey, /^sk-wg-/)
      assert.equal('keyHash' in createKeyRes.json.key, false)

      const listKeysRes = await rawHttpRequest({
        port,
        path: '/admin/api/keys',
        headers: browserHeaders
      })
      assert.equal(listKeysRes.status, 200)
      assert.equal(listKeysRes.json.keys.length, 1)
      assert.equal('keyHash' in listKeysRes.json.keys[0], false)
      assert.equal(listKeysRes.text.includes(plaintextKey), false)

      // Call OpenAI Gateway using the key just created in Web Admin API
      const chatRes = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${plaintextKey}`,
          'content-type': 'application/json'
        },
        body: {
          model: 'workbuddy-cn/glm-5.3',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }]
        }
      })
      assert.equal(chatRes.status, 200)
      assert.equal(chatRes.json.choices[0].message.content, 'echo:glm-5.3')

      // Disable API Key -> gateway immediately rejects with 401
      const disableKey = await rawHttpRequest({
        port,
        method: 'PATCH',
        path: `/admin/api/keys/${encodeURIComponent(keyId)}`,
        headers: browserHeaders,
        body: { enabled: false }
      })
      assert.equal(disableKey.status, 200)
      assert.equal(disableKey.json.key.enabled, false)

      const rejectedModels = await rawHttpRequest({
        port,
        path: '/v1/models',
        headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${plaintextKey}` }
      })
      assert.equal(rejectedModels.status, 401)

      // Revoke API Key
      const revokeKey = await rawHttpRequest({
        port,
        method: 'DELETE',
        path: `/admin/api/keys/${encodeURIComponent(keyId)}`,
        headers: browserHeaders
      })
      assert.equal(revokeKey.status, 200)
      assert.equal(revokeKey.json.revoked, true)

      // 6. Settings: rejects 0.0.0.0 (Red Line 2), accepts autoSwitch & port updates
      const badSettings = await rawHttpRequest({
        port,
        method: 'PATCH',
        path: '/admin/api/settings',
        headers: browserHeaders,
        body: { server: { bindHost: '0.0.0.0' } }
      })
      assert.equal(badSettings.status, 400)
      assert.equal(badSettings.json.error.code, 'forbidden_bind_host')

      const okSettings = await rawHttpRequest({
        port,
        method: 'PATCH',
        path: '/admin/api/settings',
        headers: browserHeaders,
        body: { failover: { autoSwitch: false } }
      })
      assert.equal(okSettings.status, 200)
      assert.equal(okSettings.json.restartRequired, false)
      assert.equal(okSettings.json.settings.failover.autoSwitch, false)
      assert.equal('apiKeys' in okSettings.json.settings, false)

      // 7. Delete account -> wipes credentials.json + removes accounts.json + prunes pool
      assert.equal(hasCredential(intlAcc.id), true)
      const delIntl = await rawHttpRequest({
        port,
        method: 'DELETE',
        path: `/admin/api/accounts/${encodeURIComponent(intlAcc.id)}`,
        headers: browserHeaders
      })
      assert.equal(delIntl.status, 200)
      assert.equal(delIntl.json.removed, true)
      assert.equal(hasCredential(intlAcc.id), false)
      assert.equal(getAccount(intlAcc.id), undefined)
      assert.ok(mocks.logoutCalls.includes(intlAcc.id))
    } finally {
      await gateway.stop()
    }
  })
})

test('web/admin-api model status: merges catalog rates, badges, busy levels, zero-credit probe, and toggles /v1/models', async () => {
  await withTempHome(async () => {
    const availability = Object.create(null)
    const enabledSet = new Set()
    let prefsUpdatedAt = 0

    const mockPlatform = {
      id: 'workbuddy-cn',
      displayName: 'WorkBuddy 国内版',
      creditUnit: 'credits',
      capabilities: { checkin: true, credits: true, freeProbe: true, hasBusy: true },
      async getCredits() {
        return { ok: true, remaining: 1000, total: 1000, daily: 100, unit: 'credits', packages: [] }
      },
      async listModels(_acc, opts = {}) {
        const all = [
          {
            id: 'deepseek-v4.1-flash',
            name: 'DeepSeek-V4.1-Flash',
            credits: 'x0.11 credits',
            badges: [{ label: '夜间折扣' }],
            contextWindow: 128000,
            maxTokens: 16384,
            inputModalities: ['text']
          },
          {
            id: 'glm-5.3',
            name: 'GLM-5.3',
            credits: 'x0.69 credits',
            contextWindow: 200000,
            maxTokens: 16384,
            inputModalities: ['text', 'image']
          },
          {
            id: 'legacy-dead-model',
            name: 'Legacy Dead Model',
            credits: 'x0.50 credits',
            inputModalities: ['text']
          }
        ]
        if (opts.enabledOnly === true) {
          return all.filter((m) => enabledSet.has(m.id))
        }
        return all
      },
      async getBusyLevels() {
        return new Map([
          ['deepseek-v4.1-flash', 'idle'],
          ['glm-5.3', 'busy']
        ])
      },
      getModelAvailability() {
        return { savedAt: Date.now(), lastSweepAt: Date.now(), models: { ...availability } }
      },
      async sweepModels(_acc, ids) {
        const results = []
        for (const id of ids) {
          const verdict = id === 'legacy-dead-model'
            ? { id, state: 'dead', detail: '模型不存在（11102 service info not found）', at: Date.now(), ms: 120 }
            : { id, state: 'ok', detail: '模型存在（探测请求未产生消耗）', at: Date.now(), ms: 85 }
          availability[id] = verdict
          results.push(verdict)
        }
        return { skipped: false, results }
      },
      getModelPrefs() {
        return { enabled: [...enabledSet], loggedOut: false, updatedAt: prefsUpdatedAt }
      },
      setModelsEnabled(ids, enabled) {
        prefsUpdatedAt = Date.now()
        for (const id of ids) {
          if (enabled) enabledSet.add(id)
          else enabledSet.delete(id)
        }
        return { saved: true, on: enabledSet.size, off: 0 }
      }
    }

    const acc = addAccount({ platform: 'workbuddy-cn', label: '模型测试号' })
    setCredential(acc.id, {
      accessToken: 'tok_models_test_secret',
      expiresAt: Date.now() + 3600_000,
      domain: 'copilot.tencent.com'
    })

    const logger = createLogger({ level: 'silent' })
    const getPlatform = (id) => (id === 'workbuddy-cn' ? mockPlatform : undefined)
    const listPlatforms = () => [mockPlatform]
    const pool = createCreditPool({ getPlatform, logger, autoCheckin: false })
    const web = createWebHandler({ pool, getPlatform, listPlatforms, logger })
    const gateway = createGatewayServer({
      pool,
      getPlatform,
      listPlatforms,
      port: 0,
      logger,
      extraHandler: web.handler
    })

    const { port } = await gateway.start()
    try {
      const h = {
        host: `127.0.0.1:${port}`,
        'x-admin-token': web.adminToken,
        'content-type': 'application/json'
      }

      // 1. Initial GET /models merges credits, badges, busy levels
      const initial = await rawHttpRequest({
        port,
        path: `/admin/api/accounts/${encodeURIComponent(acc.id)}/models`,
        headers: h
      })
      assert.equal(initial.status, 200)
      assert.equal(initial.json.summary.total, 3)
      const ds = initial.json.models.find((m) => m.id === 'deepseek-v4.1-flash')
      assert.equal(ds.credits, '0.11x')
      assert.equal(ds.busyLevel, 'idle')
      assert.equal(ds.badges[0].label, '夜间折扣')
      assert.equal(ds.enabled, true)

      // 2. Run zero-credit availability probe -> splits available (2, green + yellow) vs unavailable (1, red)
      const probed = await rawHttpRequest({
        port,
        method: 'POST',
        path: `/admin/api/accounts/${encodeURIComponent(acc.id)}/models/probe`,
        headers: h,
        body: {}
      })
      assert.equal(probed.status, 200)
      assert.equal(probed.json.probedCount, 3)
      assert.equal(probed.json.summary.probedAvailableCount, 2)
      assert.equal(probed.json.summary.warnCount, 1)
      assert.equal(probed.json.summary.unavailableCount, 1)
      const okModel = probed.json.models.find((m) => m.id === 'deepseek-v4.1-flash')
      const busyModel = probed.json.models.find((m) => m.id === 'glm-5.3')
      const deadModel = probed.json.models.find((m) => m.id === 'legacy-dead-model')
      assert.equal(okModel.light, 'green')
      assert.equal(busyModel.light, 'yellow')
      assert.equal(deadModel.light, 'red')
      assert.equal(deadModel.unusable, true)
      assert.equal(deadModel.enabled, false)
      assert.equal(deadModel.availability.state, 'dead')

      // 3. Toggle model prefs -> /v1/models reflects enabled selection immediately
      const keyRes = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/admin/api/keys',
        headers: h,
        body: { name: 'models-filter-key' }
      })
      const apiKey = keyRes.json.plaintextKey

      // Disable glm-5.3 and legacy-dead-model while keeping deepseek-v4.1-flash enabled
      const prefRes = await rawHttpRequest({
        port,
        method: 'PATCH',
        path: `/admin/api/accounts/${encodeURIComponent(acc.id)}/models/prefs`,
        headers: h,
        body: {
          ids: ['glm-5.3', 'legacy-dead-model'],
          enabled: false,
          allIds: ['deepseek-v4.1-flash', 'glm-5.3', 'legacy-dead-model']
        }
      })
      assert.equal(prefRes.status, 200)
      assert.deepEqual(prefRes.json.enabledIds, ['deepseek-v4.1-flash'])

      const v1Models = await rawHttpRequest({
        port,
        path: '/v1/models',
        headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${apiKey}` }
      })
      assert.equal(v1Models.status, 200)
      assert.deepEqual(v1Models.json.data.map((m) => m.id), ['deepseek-v4.1-flash'])
    } finally {
      await gateway.stop()
    }
  })
})
