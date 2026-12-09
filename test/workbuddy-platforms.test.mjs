import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { addAccount } from '#core/storage/accounts'
import { setCredential } from '#core/storage/credentials'
import { assertPlatformContract } from '#platforms/contract'
import { BUILTIN_PLATFORMS, registerBuiltinPlatforms } from '#platforms/index'
import { createPlatformRegistry, getPlatform, hasPlatform } from '#platforms/registry'
import {
  createWorkBuddyCnPlatform,
  WORKBUDDY_CN_CONFIG,
  workbuddyCn
} from '#platforms/workbuddy/cn'
import {
  createWorkBuddyIntlPlatform,
  WORKBUDDY_INTL_CONFIG,
  workbuddyIntl
} from '#platforms/workbuddy/intl'
import { readAvailability } from '#platforms/workbuddy/shared/catalog/availability'
import { llmError } from '#platforms/workbuddy/shared/adapter'
import { createWorkBuddyPlatform, WorkBuddyPlatform } from '#platforms/workbuddy/shared/platform'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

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

async function withIsolatedPlatformEnv(fn) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const prevFetch = globalThis.fetch
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-platforms-test-'))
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

test('workbuddy-cn and workbuddy-intl satisfy PlatformContract, register in registry, and stay strictly isolated', () => {
  assert.equal(assertPlatformContract(workbuddyCn), workbuddyCn)
  assert.equal(assertPlatformContract(workbuddyIntl), workbuddyIntl)
  const cnCreated = createWorkBuddyCnPlatform()
  const intlCreated = createWorkBuddyIntlPlatform()
  assert.equal(assertPlatformContract(cnCreated), cnCreated)
  assert.equal(assertPlatformContract(intlCreated), intlCreated)
  assert.ok(cnCreated instanceof WorkBuddyPlatform)
  assert.ok(intlCreated instanceof WorkBuddyPlatform)

  assert.equal(BUILTIN_PLATFORMS.length >= 2, true)
  assert.equal(hasPlatform('workbuddy-cn'), true)
  assert.equal(hasPlatform('workbuddy-intl'), true)
  assert.equal(getPlatform('workbuddy-cn').id, 'workbuddy-cn')
  assert.equal(getPlatform('workbuddy-intl').id, 'workbuddy-intl')

  const customRegistry = createPlatformRegistry()
  registerBuiltinPlatforms(customRegistry)
  assert.equal(customRegistry.has('workbuddy-cn'), true)
  assert.equal(customRegistry.has('workbuddy-intl'), true)

  // CN vs INTL divergence
  assert.equal(WORKBUDDY_CN_CONFIG.id, 'workbuddy-cn')
  assert.equal(WORKBUDDY_CN_CONFIG.endpoint, 'https://www.workbuddy.cn')
  assert.equal(WORKBUDDY_CN_CONFIG.apiDomain, 'www.workbuddy.cn')
  assert.equal(WORKBUDDY_CN_CONFIG.chatEndpoint, 'https://copilot.tencent.com')
  assert.equal(WORKBUDDY_CN_CONFIG.chatApiDomain, 'copilot.tencent.com')
  assert.equal(WORKBUDDY_CN_CONFIG.loginPlatform, 'workbuddy')
  assert.equal(WORKBUDDY_CN_CONFIG.userAgent, 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2')
  assert.equal(WORKBUDDY_CN_CONFIG.creditUnit, 'credits')
  assert.equal(WORKBUDDY_CN_CONFIG.capabilities.checkin, true)
  assert.equal(WORKBUDDY_CN_CONFIG.capabilities.freeProbe, true)
  assert.equal(WORKBUDDY_CN_CONFIG.capabilities.hasBusy, true)

  assert.equal(WORKBUDDY_INTL_CONFIG.id, 'workbuddy-intl')
  assert.equal(WORKBUDDY_INTL_CONFIG.endpoint, 'https://www.workbuddy.ai')
  assert.equal(WORKBUDDY_INTL_CONFIG.apiDomain, 'www.workbuddy.ai')
  assert.equal(WORKBUDDY_INTL_CONFIG.chatEndpoint, undefined)
  assert.equal(WORKBUDDY_INTL_CONFIG.chatApiDomain, undefined)
  assert.equal(WORKBUDDY_INTL_CONFIG.loginPlatform, 'workbuddy-ai')
  assert.equal(WORKBUDDY_INTL_CONFIG.userAgent, 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2')
  assert.equal(WORKBUDDY_INTL_CONFIG.creditUnit, 'credits')
  assert.equal(WORKBUDDY_INTL_CONFIG.capabilities.checkin, false)
  assert.equal(WORKBUDDY_INTL_CONFIG.capabilities.freeProbe, false)
  assert.equal(WORKBUDDY_INTL_CONFIG.capabilities.hasBusy, false)

  const cnInfo = workbuddyCn.info()
  cnInfo.capabilities.checkin = false
  assert.equal(workbuddyCn.info().capabilities.checkin, true)

  // Static isolation: intl.js must not import cn.js and vice versa
  const cnSrc = readFileSync(join(ROOT_DIR, 'src', 'platforms', 'workbuddy', 'cn.js'), 'utf8')
  const intlSrc = readFileSync(join(ROOT_DIR, 'src', 'platforms', 'workbuddy', 'intl.js'), 'utf8')
  assert.equal(/(?:from|import)\s+['"`][^'"`]*intl\.js['"`]/.test(cnSrc), false)
  assert.equal(/(?:from|import)\s+['"`][^'"`]*cn\.js['"`]/.test(intlSrc), false)
})

test('WorkBuddyPlatform implements resolveModel, streaming/non-streaming chat, toolCalls aggregation, and error throwing', async () => {
  await withIsolatedPlatformEnv(async ({ dataDir }) => {
    const platform = createWorkBuddyPlatform(WORKBUDDY_CN_CONFIG)
    const acc = addAccount({ platform: 'workbuddy-cn', label: 'Platform Chat' })
    setCredential(acc.id, {
      accessToken: 'platform_access_token_123456',
      refreshToken: 'platform_refresh_token_123456',
      expiresAt: Date.now() + 3600_000,
      domain: 'www.workbuddy.cn'
    })

    // listModels + resolveModel top-level contract fields
    globalThis.fetch = async (url) => {
      if (String(url).includes('/console/enterprises/personal/models')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            agents: [{ name: 'cli', models: ['glm-5.3'] }],
            models: [{
              id: 'glm-5.3',
              name: 'GLM 5.3',
              credits: '0.5x',
              maxInputTokens: 200000,
              maxOutputTokens: 32768,
              supportsImages: true,
              reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' }
            }]
          }
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
    }

    const models = await platform.listModels(acc, { refresh: true, dataDir })
    assert.equal(models.length, 1)
    assert.equal(models[0].id, 'glm-5.3')

    const resolved = await platform.resolveModel('glm-5.3', acc, { dataDir })
    assert.equal(resolved.id, 'glm-5.3')
    assert.equal(resolved.name, 'GLM 5.3')
    assert.equal(resolved.provider, 'workbuddy-cn')
    assert.equal(resolved.contextWindow, 200000)
    assert.equal(resolved.maxTokens, 32768)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    assert.equal(resolved.reasoning.defaultEffort, 'high')

    // chat({ stream: true }) returns AsyncIterable
    globalThis.fetch = async () => makeSseResponse([
      `data: ${JSON.stringify({ id: 's-1', choices: [{ delta: { content: 'streamed' }, finish_reason: 'stop' }] })}`,
      'data: [DONE]'
    ])
    const iterable = platform.chat({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] }, acc, { dataDir })
    assert.equal(typeof iterable[Symbol.asyncIterator], 'function')
    const streamed = []
    for await (const c of iterable) streamed.push(c)
    assert.ok(streamed.some((c) => c.type === 'text-delta' && c.text === 'streamed'))

    // chat({ stream: false }) aggregates content, reasoning, toolCalls, and usage
    globalThis.fetch = async () => makeSseResponse([
      `data: ${JSON.stringify({ id: 'ns-1', choices: [{ delta: { reasoning_content: 'thinking...' } }] })}`,
      `data: ${JSON.stringify({ id: 'ns-1', choices: [{ delta: { content: 'Checking file.' } }] })}`,
      `data: ${JSON.stringify({
        id: 'ns-1',
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }]
          }
        }]
      })}`,
      `data: ${JSON.stringify({
        id: 'ns-1',
        choices: [{
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }]
          },
          finish_reason: 'tool_calls'
        }],
        usage: { prompt_tokens: 11, completion_tokens: 7 }
      })}`,
      'data: [DONE]'
    ])

    const nonStreamed = await platform.chat(
      { model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'read a.txt' }] },
      acc,
      { dataDir }
    )
    assert.equal(nonStreamed.id, 'ns-1')
    assert.equal(nonStreamed.model, 'glm-5.3')
    assert.equal(nonStreamed.content, 'Checking file.')
    assert.equal(nonStreamed.reasoning, 'thinking...')
    assert.deepEqual(nonStreamed.toolCalls, [
      {
        id: 'call_abc',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"a.txt"}' }
      }
    ])
    assert.deepEqual(nonStreamed.usage, { inputTokens: 11, outputTokens: 7 })
    assert.equal(nonStreamed.finish.reason.kind, 'tool-calls')

    // chat({ stream: false }) throws LlmError when stream ends with error reason
    globalThis.fetch = async () => makeSseResponse([
      `data: ${JSON.stringify({ id: 'err-1', choices: [{ delta: {}, finish_reason: 'refusal' }] })}`,
      'data: [DONE]'
    ])
    await assert.rejects(
      () => platform.chat({ model: 'glm-5.3', stream: false, messages: [{ role: 'user', content: 'hi' }] }, acc, { dataDir }),
      (err) => err.name === 'LlmError' && err.code === 'INVALID_REQUEST'
    )
  })
})

test('WorkBuddyPlatform classifyError normalizes all failure classes and isolates per-account adapters', async () => {
  const platform = createWorkBuddyPlatform(WORKBUDDY_CN_CONFIG)

  const quotaErr = platform.classifyError(llmError('no quota', 'QUOTA', { status: 429 }))
  assert.deepEqual(quotaErr, { code: 'QUOTA', message: 'no quota', retryable: false, switchAccount: true, status: 429 })

  const windowErr = platform.classifyError(llmError('window', 'RATE_WINDOW_EXCEEDED', { status: 429, resetAt: 1765000000000 }))
  assert.deepEqual(windowErr, {
    code: 'RATE_WINDOW_EXCEEDED',
    message: 'window',
    retryable: false,
    switchAccount: true,
    status: 429,
    resetAt: 1765000000000
  })

  const deniedErr = platform.classifyError({ status: 403, body: '{"code":11158,"msg":"is not allowed for user type [free]"}' })
  assert.equal(deniedErr.code, 'MODEL_DENIED')
  assert.equal(deniedErr.switchAccount, true)
  assert.equal(deniedErr.retryable, false)

  const rateErr = platform.classifyError({ status: 429, body: '{"code":6020,"msg":"queue.waiting"}' })
  assert.equal(rateErr.code, 'RATE_LIMIT')
  assert.equal(rateErr.retryable, true)
  assert.equal(rateErr.switchAccount, false)

  const transportErr = platform.classifyError(new TypeError('fetch failed'))
  assert.equal(transportErr.code, 'TRANSPORT')
  assert.equal(transportErr.retryable, true)
  assert.equal(transportErr.switchAccount, false)

  for (const code of ['MODEL_NOT_FOUND', 'AUTH', 'BLOCKED', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', 'SERVER', 'MISSING_CREDENTIAL']) {
    const c = platform.classifyError(llmError(code, code))
    assert.equal(c.code, code)
    assert.equal(c.retryable, false)
    assert.equal(c.switchAccount, false)
  }

  // Per-account adapter isolation + INTL checkin gating via platform wrapper
  await withIsolatedPlatformEnv(async ({ dataDir }) => {
    const accA = addAccount({ platform: 'workbuddy-cn', label: 'A' })
    const accB = addAccount({ platform: 'workbuddy-cn', label: 'B' })
    setCredential(accA.id, { accessToken: 'tok_a_123456', refreshToken: 'ref_a', expiresAt: Date.now() + 3600_000 })
    setCredential(accB.id, { accessToken: 'tok_b_123456', refreshToken: 'ref_b', expiresAt: Date.now() + 3600_000 })

    const seenAuthHeaders = []
    globalThis.fetch = async (url, init) => {
      const target = String(url)
      if (!target.includes('/v2/chat/completions')) {
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
      }
      seenAuthHeaders.push(init.headers.Authorization)
      if (init.headers.Authorization === 'Bearer tok_a_123456') {
        return new Response('{"code":11158,"msg":"is not allowed for user type [free]"}', { status: 403 })
      }
      return makeSseResponse([
        `data: ${JSON.stringify({ id: 'b-1', choices: [{ delta: { content: 'ok-b' }, finish_reason: 'stop' }] })}`,
        'data: [DONE]'
      ])
    }

    await assert.rejects(
      () => platform.chat({ model: 'vip-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }, accA, { dataDir }),
      (e) => e.code === 'MODEL_DENIED'
    )
    const bRes = await platform.chat({ model: 'vip-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }, accB, { dataDir })
    assert.equal(bRes.content, 'ok-b')
    assert.deepEqual(seenAuthHeaders, ['Bearer tok_a_123456', 'Bearer tok_b_123456'])
    assert.equal(readAvailability('workbuddy-cn', accA.id, { dir: dataDir }).models.get('vip-model')?.state, 'denied')
    assert.equal(readAvailability('workbuddy-cn', accB.id, { dir: dataDir }).models.size, 0)

    let intlCalls = 0
    globalThis.fetch = async () => {
      intlCalls += 1
      return new Response('{}', { status: 500 })
    }
    const intlAcc = addAccount({ platform: 'workbuddy-intl', label: 'INTL' })
    assert.equal((await workbuddyIntl.getCheckinStatus(intlAcc)).supported, false)
    assert.equal((await workbuddyIntl.checkin(intlAcc)).supported, false)
    assert.equal(intlCalls, 0)
  })
})
