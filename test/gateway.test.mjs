import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createLogger } from '#core/logger'
import { createCreditPool } from '#core/pool/credit-pool'
import { instanceLockPath, readInstanceLock } from '#core/runtime/instance-lock'
import { logFilePath } from '#core/runtime/log-sink'
import { createApiKey } from '#core/storage/settings'
import { createGatewayServer, mapClassifiedErrorToOpenAi } from '#gateway/index'
import { runCli } from '../src/cli.js'
import { parseMainArgs, startStandaloneApp } from '../src/main.js'

function makeFakeError(code, message, extra = {}) {
  const err = new Error(message)
  err.name = 'LlmError'
  err.code = code
  Object.assign(err, extra)
  err.failure = { code, message, ...extra }
  return err
}

function makeFakePlatform(id, handlers = {}) {
  return {
    id,
    creditUnit: 'credits',
    capabilities: { credits: true, checkin: id === 'workbuddy-cn' },
    async getCredits(acc) {
      if (handlers.getCredits) return handlers.getCredits(acc)
      return { ok: true, remaining: acc.id.endsWith('-1') ? 1000 : 500, daily: 100, unit: 'credits' }
    },
    async getCheckinStatus() {
      return id === 'workbuddy-cn'
        ? { supported: true, ok: true, active: true, todayCheckedIn: true, streakDays: 1, dailyCredit: 100, todayCredit: 100 }
        : { supported: false }
    },
    async listModels(acc, opts) {
      if (handlers.listModels) return handlers.listModels(acc, opts)
      return [
        { id: 'glm-5.3', name: 'GLM-5.3', provider: id },
        { id: `${id}-only`, name: 'Only', provider: id }
      ]
    },
    chat(req, acc, opts) {
      return handlers.chat(req, acc, opts)
    },
    classifyError(err) {
      const code = err?.failure?.code ?? err?.code ?? 'SERVER'
      return {
        code,
        message: err?.failure?.message ?? err?.message ?? code,
        retryable: code === 'RATE_LIMIT' || code === 'TRANSPORT',
        switchAccount: code === 'QUOTA' || code === 'RATE_WINDOW_EXCEEDED' || code === 'MODEL_DENIED',
        ...(err?.resetAt !== undefined ? { resetAt: err.resetAt } : {})
      }
    }
  }
}

function parseSseBody(raw) {
  const lines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:'))
  const frames = []
  let sawDone = false
  for (const line of lines) {
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      sawDone = true
      continue
    }
    frames.push(JSON.parse(payload))
  }
  return { frames, sawDone }
}

test('gateway enforces loopback-only bindHost by default (Red Line 2)', () => {
  const pool = createCreditPool({
    getPlatform: () => undefined,
    listAccounts: () => [],
    hasCredential: () => false,
    logger: createLogger({ sink: () => {} }),
    autoCheckin: false
  })
  assert.throws(
    () => createGatewayServer({
      pool,
      getPlatform: () => undefined,
      listPlatforms: () => [],
      bindHost: '0.0.0.0',
      port: 0,
      logger: createLogger({ sink: () => {} })
    }),
    /non-loopback/i
  )
})

test('gateway /health, API key auth (401), per-key RPM rate limit (429), and deduplicated /v1/models', async () => {
  const accounts = [
    { id: 'cn-1', platform: 'workbuddy-cn', label: 'CN1', enabled: true },
    { id: 'intl-1', platform: 'workbuddy-intl', label: 'INTL1', enabled: true }
  ]
  const platforms = {
    'workbuddy-cn': makeFakePlatform('workbuddy-cn'),
    'workbuddy-intl': makeFakePlatform('workbuddy-intl')
  }
  const pool = createCreditPool({
    getPlatform: (id) => platforms[id],
    listAccounts: () => accounts,
    hasCredential: () => true,
    readSettings: () => ({ failover: { autoSwitch: true }, refresh: { balanceIntervalMs: 60_000 } }),
    logger: createLogger({ sink: () => {} }),
    autoCheckin: false
  })
  await pool.refresh({ force: true })

  const validKey = { id: 'key-rpm', name: 'rpm-test', enabled: true, rateLimitRpm: 2 }
  const gw = createGatewayServer({
    pool,
    getPlatform: (id) => platforms[id],
    listPlatforms: () => Object.values(platforms),
    verifyApiKey: (k) => (k === 'sk-wg-valid-test-key' ? validKey : undefined),
    bindHost: '127.0.0.1',
    port: 0,
    logger: createLogger({ sink: () => {} })
  })

  const { url } = await gw.start()
  try {
    // 1. /health requires no auth
    const healthRes = await fetch(`${url}/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.status, 'ok')
    assert.equal(health.pool.groups['workbuddy-cn/credits'].total, 1000)

    // 2. Missing / invalid key -> 401 OpenAI error format
    const noAuth = await fetch(`${url}/v1/models`)
    assert.equal(noAuth.status, 401)
    const noAuthBody = await noAuth.json()
    assert.equal(noAuthBody.error.type, 'authentication_error')
    assert.equal(noAuthBody.error.code, 'invalid_api_key')
    assert.equal(noAuthBody.error.param, null)

    const badAuth = await fetch(`${url}/v1/models`, { headers: { authorization: 'Bearer sk-wrong' } })
    assert.equal(badAuth.status, 401)

    // 3. Valid /v1/models strictly deduplicates bare IDs (glm-5.3 appears once)
    const modelsRes = await fetch(`${url}/v1/models`, { headers: { authorization: 'Bearer sk-wg-valid-test-key' } })
    assert.equal(modelsRes.status, 200)
    const modelsBody = await modelsRes.json()
    assert.equal(modelsBody.object, 'list')
    const ids = modelsBody.data.map((m) => m.id)
    assert.equal(new Set(ids).size, ids.length, 'must never return duplicate model IDs')
    assert.deepEqual(ids, ['glm-5.3', 'workbuddy-cn-only', 'workbuddy-intl-only'])
    const glm = modelsBody.data.find((m) => m.id === 'glm-5.3')
    assert.deepEqual(glm.platforms.sort(), ['workbuddy-cn', 'workbuddy-intl'])

    // 4. ?include_prefixed=1 adds platform-prefixed aliases (2nd request within RPM=2)
    const prefRes = await fetch(`${url}/v1/models?include_prefixed=1`, { headers: { authorization: 'Bearer sk-wg-valid-test-key' } })
    assert.equal(prefRes.status, 200)
    const prefIds = (await prefRes.json()).data.map((m) => m.id)
    assert.ok(prefIds.includes('workbuddy-cn/glm-5.3'))
    assert.ok(prefIds.includes('workbuddy-intl/glm-5.3'))
    assert.equal(new Set(prefIds).size, prefIds.length)

    // 5. 3rd request exceeds rateLimitRpm=2 -> 429 OpenAI rate_limit_error + Retry-After
    const limited = await fetch(`${url}/v1/models`, { headers: { authorization: 'Bearer sk-wg-valid-test-key' } })
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('retry-after')) >= 1)
    const limitedBody = await limited.json()
    assert.equal(limitedBody.error.type, 'rate_limit_error')
    assert.equal(limitedBody.error.code, 'rate_limit_exceeded')
  } finally {
    await gw.stop()
  }
})

test('gateway /v1/chat/completions: non-stream, consistent SSE id/created, tool_calls, and reasoning_content', async () => {
  const accounts = [{ id: 'cn-1', platform: 'workbuddy-cn', label: 'CN1', enabled: true }]
  let mode = 'text'

  const cn = makeFakePlatform('workbuddy-cn', {
    async *chat() {
      if (mode === 'tool') {
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: 'call_42', name: 'get_weather', arguments: '{"city":"Shanghai"}' }
        }
        yield { type: 'usage', usage: { inputTokens: 15, outputTokens: 10 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'reasoning-delta', index: 0, text: '思考一下' }
      yield { type: 'text-delta', index: 1, text: '你' }
      yield { type: 'text-delta', index: 1, text: '好！' }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 4, reasoningTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })

  const pool = createCreditPool({
    getPlatform: () => cn,
    listAccounts: () => accounts,
    hasCredential: () => true,
    logger: createLogger({ sink: () => {} }),
    autoCheckin: false
  })
  await pool.refresh({ force: true })

  const gw = createGatewayServer({
    pool,
    getPlatform: () => cn,
    listPlatforms: () => [cn],
    verifyApiKey: (k) => (k === 'sk-ok' ? { id: 'k1', name: 't', enabled: true } : undefined),
    bindHost: '127.0.0.1',
    port: 0,
    logger: createLogger({ sink: () => {} })
  })
  const { url } = await gw.start()

  try {
    // 1. Non-stream text + reasoning
    const res1 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-ok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }], stream: false })
    })
    assert.equal(res1.status, 200)
    const j1 = await res1.json()
    assert.equal(j1.object, 'chat.completion')
    assert.match(j1.id, /^chatcmpl-/)
    assert.equal(j1.choices[0].message.role, 'assistant')
    assert.equal(j1.choices[0].message.content, '你好！')
    assert.equal(j1.choices[0].message.reasoning_content, '思考一下')
    assert.equal(j1.choices[0].finish_reason, 'stop')
    assert.equal(j1.usage.total_tokens, 24)
    assert.equal(j1.usage.completion_tokens_details.reasoning_tokens, 3)

    // 2. Streaming SSE: EVERY chunk MUST share the exact same id and created
    const res2 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-ok', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'glm-5.3',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true }
      })
    })
    assert.equal(res2.status, 200)
    assert.match(res2.headers.get('content-type') || '', /text\/event-stream/)
    const { frames, sawDone } = parseSseBody(await res2.text())
    assert.equal(sawDone, true, 'SSE stream must end with data: [DONE]')
    assert.ok(frames.length >= 4)

    const uniqueIds = new Set(frames.map((f) => f.id))
    const uniqueCreated = new Set(frames.map((f) => f.created))
    assert.equal(uniqueIds.size, 1, 'all SSE chunks in one request must share the exact same id')
    assert.equal(uniqueCreated.size, 1, 'all SSE chunks in one request must share the exact same created')
    assert.equal(frames[0].choices[0].delta.role, 'assistant')
    const combinedText = frames.map((f) => f.choices?.[0]?.delta?.content ?? '').join('')
    assert.equal(combinedText, '你好！')
    assert.ok(frames.some((f) => f.choices?.[0]?.finish_reason === 'stop'))
    assert.ok(frames.some((f) => f.usage?.total_tokens === 24))

    // 3. Tool calls (non-stream + stream)
    mode = 'tool'
    const res3 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-ok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'weather' }], stream: false })
    })
    assert.equal(res3.status, 200)
    const j3 = await res3.json()
    assert.equal(j3.choices[0].finish_reason, 'tool_calls')
    assert.equal(j3.choices[0].message.content, null)
    assert.equal(j3.choices[0].message.tool_calls[0].function.name, 'get_weather')

    const res4 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer sk-ok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'weather' }], stream: true })
    })
    assert.equal(res4.status, 200)
    const sse4 = parseSseBody(await res4.text())
    assert.equal(sse4.sawDone, true)
    assert.equal(sse4.frames[0].choices[0].delta.tool_calls[0].function.name, 'get_weather')
    assert.ok(sse4.frames.some((f) => f.choices?.[0]?.finish_reason === 'tool_calls'))
  } finally {
    await gw.stop()
  }
})

test('gateway router: 14018/6004/11158 failover, pure 11102 NO failover, 6020 retry, Red Line 4 mid-stream lock, and OpenAI error mapping', async () => {
  const accounts = [
    { id: 'cn-1', platform: 'workbuddy-cn', label: 'A1', enabled: true },
    { id: 'cn-2', platform: 'workbuddy-cn', label: 'A2', enabled: true }
  ]
  let scenario = 'quota'
  const calledAccounts = []
  let cn1Attempts = 0

  const cn = makeFakePlatform('workbuddy-cn', {
    async getCredits(acc) {
      return { ok: true, remaining: acc.id === 'cn-1' ? 2000 : 800, daily: 100, unit: 'credits' }
    },
    async *chat(req, acc) {
      calledAccounts.push(acc.id)
      if (scenario === 'quota') {
        if (acc.id === 'cn-1') throw makeFakeError('QUOTA', '14018 credits exhausted', { status: 429 })
        yield { type: 'text-delta', text: 'switched-ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (scenario === 'rate-window') {
        if (acc.id === 'cn-1') {
          throw makeFakeError('RATE_WINDOW_EXCEEDED', '6004 frequency limit', {
            status: 429,
            resetAt: Date.now() + 600_000
          })
        }
        yield { type: 'text-delta', text: 'cooldown-switched' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (scenario === 'denied') {
        if (acc.id === 'cn-1') throw makeFakeError('MODEL_DENIED', '11158 denied', { status: 403 })
        yield { type: 'text-delta', text: 'denied-switched' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (scenario === 'not-found') {
        throw makeFakeError('MODEL_NOT_FOUND', '11102 service info not found', { status: 400 })
      }
      if (scenario === 'queue-retry') {
        cn1Attempts += 1
        if (cn1Attempts === 1) throw makeFakeError('RATE_LIMIT', '6020 queue', { status: 429 })
        yield { type: 'text-delta', text: 'retried-ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (scenario === 'mid-stream') {
        yield { type: 'text-delta', text: '半句' }
        throw makeFakeError('QUOTA', '14018 mid stream', { status: 429 })
      }
      if (scenario === 'all-quota') {
        throw makeFakeError('QUOTA', '14018 exhausted', { status: 429 })
      }
    }
  })

  const pool = createCreditPool({
    getPlatform: () => cn,
    listAccounts: () => accounts,
    hasCredential: () => true,
    logger: createLogger({ sink: () => {} }),
    autoCheckin: false
  })
  await pool.refresh({ force: true })

  const gw = createGatewayServer({
    pool,
    getPlatform: () => cn,
    listPlatforms: () => [cn],
    verifyApiKey: () => ({ id: 'k1', name: 't', enabled: true }),
    bindHost: '127.0.0.1',
    port: 0,
    retryDelaysMs: [10, 20],
    logger: createLogger({ sink: () => {} })
  })
  const { url } = await gw.start()

  const postChat = (body) => fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer sk-ok', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

  try {
    // 1. 14018 QUOTA -> seamless failover cn-1 -> cn-2
    scenario = 'quota'
    calledAccounts.length = 0
    const r1 = await postChat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q1' }], stream: false })
    assert.equal(r1.status, 200)
    assert.equal((await r1.json()).choices[0].message.content, 'switched-ok')
    assert.deepEqual(calledAccounts, ['cn-1', 'cn-2'])
    assert.equal(pool.snapshot().lastSwitch.to, 'cn-2')

    // Reset pool state between scenarios
    pool.clearAccountState('all')
    pool.affinity.clear()

    // 2. 6004 RATE_WINDOW_EXCEEDED -> cooldown cn-1 & failover cn-2
    scenario = 'rate-window'
    calledAccounts.length = 0
    const r2 = await postChat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q2' }], stream: false })
    assert.equal(r2.status, 200)
    assert.equal((await r2.json()).choices[0].message.content, 'cooldown-switched')
    assert.deepEqual(calledAccounts, ['cn-1', 'cn-2'])
    assert.equal(pool.snapshot().groups['workbuddy-cn/credits'].accounts.find((a) => a.id === 'cn-1').status, 'cooling')

    pool.clearAccountState('all')
    pool.affinity.clear()

    // 3. 11158 MODEL_DENIED -> failover cn-1 -> cn-2
    scenario = 'denied'
    calledAccounts.length = 0
    const r3 = await postChat({ model: 'pro-x', messages: [{ role: 'user', content: 'q3' }], stream: false })
    assert.equal(r3.status, 200)
    assert.equal((await r3.json()).choices[0].message.content, 'denied-switched')
    assert.deepEqual(calledAccounts, ['cn-1', 'cn-2'])

    pool.clearAccountState('all')
    pool.affinity.clear()

    // 4. Pure 11102 MODEL_NOT_FOUND -> NO failover (only 1 attempt!), returns 404 OpenAI error
    scenario = 'not-found'
    calledAccounts.length = 0
    const r4 = await postChat({ model: 'deleted-model', messages: [{ role: 'user', content: 'q4' }], stream: false })
    assert.equal(r4.status, 404)
    const b4 = await r4.json()
    assert.equal(b4.error.code, 'model_not_found')
    assert.equal(calledAccounts.length, 1, 'pure 11102 must NOT switch accounts')

    pool.clearAccountState('all')
    pool.affinity.clear()

    // 5. 6020 RATE_LIMIT -> retries on same account and succeeds
    scenario = 'queue-retry'
    cn1Attempts = 0
    calledAccounts.length = 0
    const r5 = await postChat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q5' }], stream: false })
    assert.equal(r5.status, 200)
    assert.equal((await r5.json()).choices[0].message.content, 'retried-ok')
    assert.deepEqual(calledAccounts, ['cn-1', 'cn-1'])

    pool.clearAccountState('all')
    pool.affinity.clear()

    // 6. Red Line 4: mid-stream error after first chunk MUST NOT switch to cn-2
    scenario = 'mid-stream'
    calledAccounts.length = 0
    const r6 = await postChat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q6' }], stream: true })
    assert.equal(r6.status, 200)
    const raw6 = await r6.text()
    assert.match(raw6, /半句/)
    assert.deepEqual(calledAccounts, ['cn-1'], 'must NEVER failover after first chunk emitted')

    pool.clearAccountState('all')
    pool.affinity.clear()

    // 7. All accounts exhausted -> 429 OpenAI insufficient_quota (never WorkBuddy {code:14018})
    scenario = 'all-quota'
    calledAccounts.length = 0
    const r7 = await postChat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'q7' }], stream: true })
    assert.equal(r7.status, 429, 'pre-first-chunk failure on stream=true must still return HTTP 429 JSON, not 200 SSE')
    const b7 = await r7.json()
    assert.equal(b7.error.type, 'insufficient_quota')
    assert.equal(b7.error.code, 'insufficient_quota')
    assert.equal('msg' in b7, false)
    assert.deepEqual(calledAccounts, ['cn-1', 'cn-2'])

    // Verify OpenAI error mapping helper does not leak tokens
    const mapped = mapClassifiedErrorToOpenAi({ code: 'SERVER', message: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig1234567890' })
    assert.ok(!mapped.body.error.message.includes('sig1234567890'))
  } finally {
    await gw.stop()
  }
})

test('cli key create/list/revoke and startStandaloneApp boot cleanly on 127.0.0.1', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'wg-main-test-'))
  const prevHome = process.env.WOOLGATHERING_HOME

  try {
    process.env.WOOLGATHERING_HOME = tempHome
    const createOut = []
    const createCode = await runCli(['key', 'create', '--name', 'local-dev', '--rpm', '30'], {
      stdout: (line) => createOut.push(line),
      stderr: () => {},
      logger: createLogger({ sink: () => {} })
    })
    assert.equal(createCode, 0)
    const keyLine = createOut.find((l) => l.includes('sk-wg-'))
    assert.ok(keyLine, 'key create must print plaintext sk-wg-... key once')
    const plaintextKey = /(sk-wg-[0-9a-f]+)/.exec(keyLine)[1]
    const idMatch = /id=([^\s,]+)/.exec(createOut[0])
    assert.ok(idMatch)
    const keyId = idMatch[1]

    const listOut = []
    const listCode = await runCli(['key', 'list'], {
      stdout: (line) => listOut.push(line),
      stderr: () => {},
      logger: createLogger({ sink: () => {} })
    })
    assert.equal(listCode, 0)
    assert.ok(!listOut.join('\n').includes(plaintextKey), 'key list must never show plaintext key')

    const app = await startStandaloneApp({
      bindHost: '127.0.0.1',
      port: 0,
      autoCheckin: false,
      startTimers: false,
      waitInitialRefresh: false,
      logger: createLogger({ sink: () => {} })
    })
    try {
      const h = await fetch(`${app.url}/health`)
      assert.equal(h.status, 200)
      const m = await fetch(`${app.url}/v1/models`, { headers: { authorization: `Bearer ${plaintextKey}` } })
      assert.equal(m.status, 200)
      assert.deepEqual((await m.json()).data, [])
    } finally {
      await app.stop()
    }

    const revCode = await runCli(['key', 'revoke', keyId, '--yes'], {
      stdout: () => {},
      stderr: () => {},
      logger: createLogger({ sink: () => {} })
    })
    assert.equal(revCode, 0)

    // Sanity check createApiKey directly still returns valid key
    const direct = createApiKey('extra')
    assert.match(direct.plaintextKey, /^sk-wg-/)
  } finally {
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('main headless mode (--no-web --log-file --single-instance) disables Web UI/Admin API and protects against duplicate launch', async () => {
  assert.deepEqual(
    parseMainArgs(['--no-web', '--log-file', '--single-instance', '--no-auto-checkin', '--host', '127.0.0.1', '--port=4321']),
    {
      enableWeb: false,
      logFile: true,
      singleInstance: true,
      autoCheckin: false,
      bindHost: '127.0.0.1',
      port: 4321
    }
  )

  const tempHome = mkdtempSync(join(tmpdir(), 'wg-headless-test-'))
  const prevHome = process.env.WOOLGATHERING_HOME
  process.env.WOOLGATHERING_HOME = tempHome
  try {
    const { plaintextKey } = createApiKey('opencode-headless')
    const app = await startStandaloneApp({
      bindHost: '127.0.0.1',
      port: 0,
      enableWeb: false,
      logFile: true,
      mirrorConsole: false,
      singleInstance: true,
      autoCheckin: false,
      startTimers: false,
      waitInitialRefresh: false
    })

    try {
      assert.equal(app.alreadyRunning, false)
      assert.equal(app.webEnabled, false)
      assert.equal(app.adminToken, undefined)

      // /health and /v1/models work cleanly
      const h = await fetch(`${app.url}/health`)
      assert.equal(h.status, 200)
      const m = await fetch(`${app.url}/v1/models`, { headers: { authorization: `Bearer ${plaintextKey}` } })
      assert.equal(m.status, 200)

      // Web UI (/) and /admin/api/* are completely disabled (404)
      const rootRes = await fetch(`${app.url}/`)
      assert.equal(rootRes.status, 404)
      const adminRes = await fetch(`${app.url}/admin/api/pool`)
      assert.equal(adminRes.status, 404)

      // Single-instance lock recorded bound URL & log file written without plaintext key
      const lock = readInstanceLock()
      assert.equal(lock.pid, process.pid)
      assert.equal(lock.url, app.url)
      assert.equal(existsSync(logFilePath()), true)
      assert.equal(readFileSync(logFilePath(), 'utf8').includes(plaintextKey), false)

      // Duplicate launch from another PID exits 0 cleanly without EADDRINUSE
      const mainPath = fileURLToPath(new URL('../src/main.js', import.meta.url))
      const dupOut = execFileSync(
        process.execPath,
        [mainPath, '--no-web', '--single-instance', '--no-auto-checkin', '--port', String(app.port)],
        {
          env: { ...process.env, WOOLGATHERING_HOME: tempHome },
          encoding: 'utf8',
          windowsHide: true
        }
      )
      assert.match(dupOut, /检测到已有运行中的 woolgathering 实例/)
    } finally {
      await app.stop()
    }
    assert.equal(existsSync(instanceLockPath()), false, 'stop() must release instance lock')
  } finally {
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})
