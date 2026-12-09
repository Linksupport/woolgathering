import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { addAccount } from '#core/storage/accounts'
import { readCredentialSecret, setCredential } from '#core/storage/credentials'
import {
  CATALOG_TTL_MS,
  chatRoutes,
  llmError,
  parseResetAt,
  requestFailure,
  WorkBuddyAdapter
} from '#platforms/workbuddy/shared/adapter'
import { readAvailability } from '#platforms/workbuddy/shared/catalog/availability'
import { sanitizeSystem as openaiSanitizeSystem } from '#platforms/workbuddy/shared/sse/openai-input'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

const CN_CONFIG = {
  id: 'workbuddy-cn',
  platform: 'workbuddy',
  loginPlatform: 'workbuddy',
  endpoint: 'https://cn-fallback.example.invalid',
  apiDomain: 'www.workbuddy.cn',
  chatEndpoint: 'https://cn-chat.example.invalid',
  chatApiDomain: 'copilot.tencent.com',
  productCode: 'workbuddy',
  ideName: 'WorkBuddy',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
  version: '5.5.2',
  creditUnit: 'credits',
  freeProbe: true,
  hasBusy: true,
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
  productCode: 'workbuddy',
  ideName: 'WorkBuddy',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
  version: '5.5.2',
  creditUnit: 'credits',
  freeProbe: false,
  hasBusy: false,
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

function makeSseResponse(lines, status = 200) {
  const payload = lines.join('\n') + '\n'
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    }
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' }
  })
}

async function withIsolatedAdapterEnv(fn) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const prevFetch = globalThis.fetch
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-adapter-test-'))
  process.env.WOOLGATHERING_HOME = join(tempRoot, 'home')
  const dataDir = join(tempRoot, 'data')
  try {
    return await fn({ tempRoot, dataDir })
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('workbuddy/adapter exports helpers, chatRoutes, parseResetAt, llmError, and strict requestFailure 429 precedence', () => {
  assert.equal(CATALOG_TTL_MS, 10 * 60_000)

  const cnRoutes = chatRoutes(CN_CONFIG)
  assert.equal(cnRoutes.length, 2)
  assert.equal(cnRoutes[0].endpoint, 'https://cn-chat.example.invalid')
  assert.equal(cnRoutes[0].apiDomain, 'copilot.tencent.com')
  assert.equal(cnRoutes[1].endpoint, 'https://cn-fallback.example.invalid')
  assert.equal(cnRoutes[1].apiDomain, 'www.workbuddy.cn')

  const intlRoutes = chatRoutes(INTL_CONFIG)
  assert.equal(intlRoutes.length, 1)
  assert.equal(intlRoutes[0].endpoint, 'https://intl.example.invalid')

  const err = llmError('Quota hit', 'QUOTA', { status: 429, resetAt: 1765000000000 })
  assert.equal(err.name, 'LlmError')
  assert.equal(err.code, 'QUOTA')
  assert.deepEqual(err.failure, {
    message: 'Quota hit',
    code: 'QUOTA',
    status: 429,
    resetAt: 1765000000000
  })

  // parseResetAt across UTC+8, GMT+08:00, ISO 8601
  assert.equal(
    parseResetAt('2026-10-24 17:54:53 UTC+8', ''),
    Date.parse('2026-10-24T17:54:53+08:00')
  )
  assert.equal(
    parseResetAt('2026-10-24 17:54:53 GMT+08:00', ''),
    Date.parse('2026-10-24T17:54:53+08:00')
  )
  assert.equal(
    parseResetAt(undefined, '{"msg":"usage exceeds frequency limit, reset at 2026-10-24T09:54:53Z"}'),
    Date.parse('2026-10-24T09:54:53Z')
  )
  assert.equal(parseResetAt('', ''), undefined)

  // Strict 429 check order: 6020 -> 模型繁忙 -> 14018 QUOTA -> 6004 RATE_WINDOW_EXCEEDED -> generic RATE_LIMIT
  const fQueue = requestFailure('workbuddy-cn', 429, JSON.stringify({
    code: 6020,
    msg: 'queue.waiting 模型繁忙 14018 6004'
  }))
  assert.equal(fQueue.code, 'RATE_LIMIT')

  const fBusy = requestFailure('workbuddy-cn', 429, JSON.stringify({
    code: 9999,
    msg: '模型繁忙 14018 credits exhausted 6004 reset at 2026-10-24T09:54:53Z'
  }))
  assert.equal(fBusy.code, 'RATE_LIMIT')

  const fQuota = requestFailure('workbuddy-cn', 429, JSON.stringify({
    code: 14018,
    msg: 'credits exhausted 6004 reset at 2026-10-24T09:54:53Z'
  }))
  assert.equal(fQuota.code, 'QUOTA')

  const rateMsg = '请求超出频率限制，将在 2026-10-24 17:54:53 UTC+8 重置'
  const fWindow = requestFailure('workbuddy-cn', 429, JSON.stringify({
    code: 6004,
    msg: rateMsg
  }))
  assert.equal(fWindow.code, 'RATE_WINDOW_EXCEEDED')
  assert.equal(fWindow.status, 429)
  assert.equal(fWindow.resetAt, Date.parse('2026-10-24T17:54:53+08:00'))
  assert.equal(fWindow.failure.resetAt, Date.parse('2026-10-24T17:54:53+08:00'))
  assert.ok(fWindow.message.includes('2026-10-24 17:54:53 UTC+8'))

  const fGeneric429 = requestFailure('workbuddy-cn', 429, '{"msg":"too many requests"}')
  assert.equal(fGeneric429.code, 'RATE_LIMIT')

  // 11102 split & 11158
  const dead11102 = requestFailure('workbuddy-cn', 400, '{"code":11102,"msg":"model [glm-4.6] service info not found"}')
  assert.equal(dead11102.code, 'MODEL_NOT_FOUND')

  const denied11102 = requestFailure('workbuddy-cn', 400, '{"code":11102,"msg":"model [gpt-5.3-codex] is only available for authorized users"}')
  assert.equal(denied11102.code, 'MODEL_DENIED')

  const denied11158 = requestFailure('workbuddy-cn', 403, '{"code":11158,"msg":"is not allowed for user type [free]"}')
  assert.equal(denied11158.code, 'MODEL_DENIED')

  assert.equal(requestFailure('workbuddy-cn', 401, 'unauthorized').code, 'AUTH')
  assert.equal(requestFailure('workbuddy-cn', 400, '{"code":11128,"msg":"unapproved channel"}').code, 'BLOCKED')
  assert.equal(requestFailure('workbuddy-cn', 400, 'prompt is too long').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(requestFailure('workbuddy-cn', 400, 'bad json').code, 'INVALID_REQUEST')
  assert.equal(requestFailure('workbuddy-cn', 503, 'upstream error').code, 'SERVER')
})

test('workbuddy/adapter builds semantic headers/bodies, reuses sanitizeSystem, and isolates concurrent options.sessionId', async () => {
  await withIsolatedAdapterEnv(async ({ dataDir }) => {
    const acc = addAccount({ platform: 'workbuddy-cn', label: 'Stream Acc' })
    setCredential(acc.id, {
      accessToken: 'adapter_access_token_123456',
      refreshToken: 'adapter_refresh_token_123456',
      expiresAt: Date.now() + 3600_000,
      domain: 'www.workbuddy.cn'
    })

    const adapter = new WorkBuddyAdapter(CN_CONFIG, { accountId: acc.id, dataDir, sessionId: 'default-sess-001' })
    assert.equal(
      adapter.sanitizeSystem('DeepSeek Harness. Files must be explicitly referenced. Relative paths resolve from the workspace root.'),
      openaiSanitizeSystem('DeepSeek Harness. Files must be explicitly referenced. Relative paths resolve from the workspace root.')
    )

    const built = adapter.buildBody({
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } },
        { name: 'list_dir', description: 'List', parameters: { type: 'object' } }
      ],
      maxTokens: 2048,
      temperature: 0.2,
      stop: ['END'],
      reasoningEffort: 'xhigh'
    }, 'glm-5.3', { maxTokens: 4096, defaultEffort: 'high', efforts: { high: 'high', xhigh: 'xhigh' } }, 'sess-build')

    assert.equal(built.model, 'glm-5.3')
    assert.equal(built.stream, true)
    assert.deepEqual(built.stream_options, { include_usage: true })
    assert.equal(built.prompt_cache_key, 'sess-build')
    assert.equal(built.max_tokens, 2048)
    assert.equal(built.temperature, 0.2)
    assert.deepEqual(built.stop, ['END'])
    assert.equal(built.reasoning_effort, 'xhigh')
    assert.equal('thinking' in built, false)
    assert.equal(built.tools.length, 2)

    const capturedRequests = []
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (!target.includes('/v2/chat/completions')) {
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
      }
      capturedRequests.push({
        url: target,
        headers: init.headers,
        body: JSON.parse(init.body)
      })
      return makeSseResponse([
        `data: ${JSON.stringify({ id: 'resp-1', choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}`,
        'data: [DONE]'
      ])
    }

    const collect = async (opts) => {
      const chunks = []
      for await (const c of adapter.stream(opts)) chunks.push(c)
      return chunks
    }

    await Promise.all([
      collect({ model: 'glm-5.3', sessionId: 'sess-alpha', messages: [{ role: 'user', content: 'hello' }] }),
      collect({ model: 'glm-5.3', sessionId: 'sess-beta', messages: [{ role: 'user', content: 'hello' }] })
    ])

    assert.equal(capturedRequests.length, 2)
    const reqA = capturedRequests.find((r) => r.body.prompt_cache_key === 'sess-alpha')
    const reqB = capturedRequests.find((r) => r.body.prompt_cache_key === 'sess-beta')
    assert.ok(reqA && reqB)
    assert.equal(reqA.headers['X-Session-ID'], 'sess-alpha')
    assert.equal(reqA.headers['X-Conversation-ID'], 'sess-alpha')
    assert.equal(reqB.headers['X-Session-ID'], 'sess-beta')
    assert.equal(reqB.headers['X-Conversation-ID'], 'sess-beta')
    assert.notEqual(reqA.headers['X-Conversation-Message-ID'], reqB.headers['X-Conversation-Message-ID'])
    assert.equal(reqA.headers['X-Conversation-Message-ID'], reqA.headers['X-Request-ID'])
    assert.equal(reqA.headers['X-Conversation-Message-ID'], reqA.headers['X-Conversation-Request-ID'])
    assert.equal(reqA.headers['X-Agent-Intent'], 'craft')
    assert.equal(reqA.headers['X-Agent-Runtime'], 'local-agent')
    assert.equal(reqA.headers['X-IDE-Name'], 'WorkBuddy')
    assert.equal(reqA.headers['X-Model-ID'], 'glm-5.3')
    assert.equal(adapter.sessionId, 'default-sess-001', 'Per-call sessionId must not mutate adapter default sessionId')
  })
})

test('workbuddy/adapter handles 11128 local session rotation + route fallback, 403/401 auth split, 11102/11158 availability ledger, and RECOVERY_ROUNDS', async () => {
  await withIsolatedAdapterEnv(async ({ dataDir }) => {
    const accA = addAccount({ platform: 'workbuddy-cn', label: 'Acc A' })
    const accB = addAccount({ platform: 'workbuddy-cn', label: 'Acc B' })
    for (const id of [accA.id, accB.id]) {
      setCredential(id, {
        accessToken: `tok_${id}_1234567890`,
        refreshToken: `ref_${id}_1234567890`,
        expiresAt: Date.now() + 3600_000,
        domain: 'www.workbuddy.cn'
      })
    }

    const adapterA = new WorkBuddyAdapter(CN_CONFIG, { accountId: accA.id, dataDir, sessionId: 'base-sess-A' })

    // 1. 11128 with options.sessionId rotates locally AND falls back to routes[1] without mutating adapter.sessionId
    const seen11128 = []
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (!target.includes('/v2/chat/completions')) {
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
      }
      seen11128.push({
        url: target,
        sessionId: init.headers['X-Session-ID'],
        bodySession: JSON.parse(init.body).prompt_cache_key
      })
      if (seen11128.length <= 2) {
        return new Response(JSON.stringify({ code: 11128, msg: 'unapproved channel' }), { status: 400 })
      }
      return makeSseResponse([
        `data: ${JSON.stringify({ id: 'ok-fb', choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] })}`,
        'data: [DONE]'
      ])
    }

    const fbChunks = []
    for await (const c of adapterA.stream({ model: 'glm-5.3', sessionId: 'caller-sess-1', messages: [{ role: 'user', content: 'hi' }] })) {
      fbChunks.push(c)
    }
    assert.equal(seen11128.length, 3)
    assert.equal(seen11128[0].sessionId, 'caller-sess-1')
    assert.notEqual(seen11128[1].sessionId, 'caller-sess-1')
    assert.equal(seen11128[1].sessionId, seen11128[1].bodySession)
    assert.ok(seen11128[2].url.startsWith('https://cn-fallback.example.invalid'))
    assert.equal(adapterA.sessionId, 'base-sess-A')
    assert.ok(fbChunks.some((c) => c.type === 'text-delta' && c.text === 'recovered'))

    // 2. 403 with 11158 skips forced refreshAccount, throws MODEL_DENIED, and writes denied to accA only
    let refreshHits = 0
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        refreshHits += 1
        return new Response('{}', { status: 500 })
      }
      return new Response(JSON.stringify({ code: 11158, msg: 'is not allowed for user type [free]' }), { status: 403 })
    }
    await assert.rejects(
      async () => {
        for await (const _ of adapterA.stream({ model: 'gpt-5.3-codex', messages: [{ role: 'user', content: 'hi' }] })) {
          // drain
        }
      },
      (err) => err.code === 'MODEL_DENIED'
    )
    assert.equal(refreshHits, 0, '403 11158 must NOT trigger forced token refresh')
    assert.equal(readAvailability('workbuddy-cn', accA.id, { dir: dataDir }).models.get('gpt-5.3-codex')?.state, 'denied')
    assert.equal(readAvailability('workbuddy-cn', accB.id, { dir: dataDir }).models.size, 0)

    // 3. 400 with permission-type 11102 writes denied; pure 11102 writes dead
    globalThis.fetch = async () => new Response(
      JSON.stringify({ code: 11102, msg: 'model [vip-1] is only available for authorized users' }),
      { status: 400 }
    )
    await assert.rejects(
      async () => {
        for await (const _ of adapterA.stream({ model: 'vip-1', messages: [{ role: 'user', content: 'hi' }] })) {
          // drain
        }
      },
      (err) => err.code === 'MODEL_DENIED'
    )
    assert.equal(readAvailability('workbuddy-cn', accA.id, { dir: dataDir }).models.get('vip-1')?.state, 'denied')

    globalThis.fetch = async () => new Response(
      JSON.stringify({ code: 11102, msg: 'model [dead-1] service info not found' }),
      { status: 400 }
    )
    await assert.rejects(
      async () => {
        for await (const _ of adapterA.stream({ model: 'dead-1', messages: [{ role: 'user', content: 'hi' }] })) {
          // drain
        }
      },
      (err) => err.code === 'MODEL_NOT_FOUND'
    )
    assert.equal(readAvailability('workbuddy-cn', accA.id, { dir: dataDir }).models.get('dead-1')?.state, 'dead')

    // 4. Genuine 401 triggers forced refresh once and retries
    let authRetryCount = 0
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/v2/plugin/auth/token/refresh')) {
        refreshHits += 1
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: 'refreshed_adapter_token_99999', expiresIn: 7200 }
        }), { status: 200 })
      }
      if (!target.includes('/v2/chat/completions')) {
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
      }
      authRetryCount += 1
      if (authRetryCount === 1) {
        return new Response('unauthorized', { status: 401 })
      }
      assert.equal(init.headers.Authorization, 'Bearer refreshed_adapter_token_99999')
      return makeSseResponse([
        `data: ${JSON.stringify({ id: 'after-401', choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })}`,
        'data: [DONE]'
      ])
    }
    const authChunks = []
    for await (const c of adapterA.stream({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })) {
      authChunks.push(c)
    }
    assert.equal(refreshHits, 1)
    assert.equal(authRetryCount, 2)
    assert.equal(readCredentialSecret(accA.id).accessToken, 'refreshed_adapter_token_99999')

    // 5. RECOVERY_ROUNDS = 1 continues a cut stream once and merges usage
    let roundCalls = 0
    globalThis.fetch = async (url) => {
      if (!String(url).includes('/v2/chat/completions')) {
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
      }
      roundCalls += 1
      if (roundCalls === 1) {
        return makeSseResponse([
          `data: ${JSON.stringify({ id: 'r1', choices: [{ delta: { content: 'Part 1 ' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}`
        ])
      }
      return makeSseResponse([
        `data: ${JSON.stringify({ id: 'r2', choices: [{ delta: { content: 'Part 2' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6 } })}`,
        'data: [DONE]'
      ])
    }
    const recChunks = []
    for await (const c of adapterA.stream({ model: 'glm-5.3', messages: [{ role: 'user', content: 'write' }] })) {
      recChunks.push(c)
    }
    assert.equal(roundCalls, 2)
    const texts = recChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    assert.equal(texts, 'Part 1 Part 2')
    const usageChunk = recChunks.find((c) => c.type === 'usage')
    assert.deepEqual(usageChunk?.usage, { inputTokens: 22, outputTokens: 10 })
    const finishChunk = recChunks.find((c) => c.type === 'finish')
    assert.equal(finishChunk.reason.kind, 'stop')

    // 6. listModels + resolveModel with dataDir forwarding & zero DSH/wire coupling
    globalThis.fetch = async (url) => {
      if (String(url).includes('/console/enterprises/personal/models')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            agents: [{ name: 'cli', models: ['glm-5.3'] }],
            models: [{
              id: 'glm-5.3',
              name: 'GLM 5.3',
              credits: '0.7x',
              maxInputTokens: 128000,
              maxOutputTokens: 16384,
              supportsImages: true,
              reasoning: { supportedEfforts: ['medium', 'high'], defaultEffort: 'high' }
            }]
          }
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
    }
    const listed = await adapterA.listModels({ refresh: true })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].provider, 'workbuddy-cn')
    assert.equal(listed[0].contextWindow, 128000)
    assert.equal(listed[0].maxTokens, 16384)
    assert.deepEqual(listed[0].inputModalities, ['text', 'image'])

    const resolved = await adapterA.resolveModel('glm-5.3')
    assert.equal(resolved.id, 'glm-5.3')
    assert.equal(resolved.provider, 'workbuddy-cn')
    assert.equal(resolved.contextWindow, 128000)
    assert.equal(resolved.maxTokens, 16384)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.equal(resolved.reasoning.defaultEffort, 'high')
  })

  const adapterSource = readFileSync(
    join(ROOT_DIR, 'src', 'platforms', 'workbuddy', 'shared', 'adapter.js'),
    'utf8'
  )
  assert.equal(/ctx\.get\s*\(\s*['"`]attachments['"`]\s*\)/.test(adapterSource), false)
  assert.equal(/REJECTED_DUMP_PATH|notifyModelTopology|wire\.js/.test(adapterSource), false)
})
