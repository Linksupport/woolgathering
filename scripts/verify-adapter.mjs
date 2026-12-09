#!/usr/bin/env node
/**
 * Verification script for the standalone WorkBuddy adapter.
 *
 * Modes:
 *   node scripts/verify-adapter.mjs --mock   Offline mock SSE verification
 *   node scripts/verify-adapter.mjs          Read-only live inference test
 *
 * Environment variables (live mode):
 *   WOOLGATHERING_HOME  Storage directory (default: ~/.woolgathering)
 *   WB_TEST_ACCOUNT     Account ID to test (default: first enabled account with credentials)
 *   WB_TEST_MODEL       Model ID to query (default: glm-5.3)
 *
 * Safety guarantees:
 *   - Mock mode runs strictly inside an isolated temp $WOOLGATHERING_HOME
 *   - Scrubs and asserts zero token leakage across all logs and output
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { localDayKey, responseCode } from '#core/http/client'
import { createLogger, redactSecrets } from '#core/logger'
import { addAccount, listAccounts } from '#core/storage/accounts'
import { hasCredential, readCredentialSecret, setCredential } from '#core/storage/credentials'
import '#platforms/index'
import { getPlatform } from '#platforms/registry'
import { WorkBuddyAdapter } from '#platforms/workbuddy/shared/adapter'
import { awaitPendingRefreshes } from '#platforms/workbuddy/shared/auth'

const MOCK_MODE = process.argv.includes('--mock')
const capturedLogs = []
const registeredSecrets = []

const logger = createLogger({
  prefix: '[woolgathering:verify]',
  level: 'info',
  sink(entry) {
    capturedLogs.push(entry)
    const line = `${entry.time} ${entry.level.toUpperCase()} ${entry.message}`
    if (entry.level === 'error') console.error(line)
    else if (entry.level === 'warn') console.warn(line)
    else console.log(line)
  }
})

/**
 * Assert that neither JWT-shaped strings nor any registered secret appears in
 * logs or user-facing output.
 *
 * @param {string[]} secrets
 * @param {string[]} texts
 */
export function assertNoTokenLeak(secrets, texts) {
  const jwtPattern = /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/
  for (const text of texts) {
    assert.ok(!jwtPattern.test(text), '检测到疑似 JWT 明文泄露！')
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= 8) {
        assert.ok(!text.includes(secret), '检测到已注册凭据明文泄露！')
      }
    }
  }
}

const originalFetch = globalThis.fetch
const previousHome = process.env.WOOLGATHERING_HOME
const tempHome = MOCK_MODE ? mkdtempSync(join(tmpdir(), 'woolgathering-verify-')) : undefined

try {
  assert.equal(responseCode({ code: 0 }), 0)
  assert.match(localDayKey(), /^\d{4}-\d{2}-\d{2}$/)

  const model = process.env.WB_TEST_MODEL || 'glm-5.3'
  let account

  if (MOCK_MODE) {
    process.env.WOOLGATHERING_HOME = tempHome
    const platformId = process.env.WB_TEST_PLATFORM || 'workbuddy-cn'
    const fakeToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJtb2NrLXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.mock_signature_value_123456'
    registeredSecrets.push(fakeToken)
    logger.registerSecret(fakeToken)

    account = addAccount({ platform: platformId, label: 'verify-mock' })
    setCredential(account.id, {
      accessToken: fakeToken,
      expiresAt: Date.now() + 3600_000
    })

    globalThis.fetch = async () => new Response([
      'data: {"id":"chatcmpl-mock-verify","choices":[{"delta":{"content":"你"}}]}',
      'data: {"id":"chatcmpl-mock-verify","choices":[{"delta":{"content":"好"}}]}',
      'data: {"id":"chatcmpl-mock-verify","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2}}',
      'data: [DONE]',
      ''
    ].join('\n\n'), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  } else {
    const preferredId = process.env.WB_TEST_ACCOUNT
    const accounts = listAccounts({ enabled: true })
    account = preferredId
      ? accounts.find((entry) => entry.id === preferredId && hasCredential(entry.id))
      : accounts.find((entry) => hasCredential(entry.id))
    assert.ok(account, '在 $WOOLGATHERING_HOME 中未找到已登录且启用的账号，请先运行 CLI 登录或传入 --mock')

    const secret = readCredentialSecret(account.id)
    if (typeof secret?.accessToken === 'string' && secret.accessToken.length > 0) {
      registeredSecrets.push(secret.accessToken)
      logger.registerSecret(secret.accessToken)
    }
    if (typeof secret?.refreshToken === 'string' && secret.refreshToken.length > 0) {
      registeredSecrets.push(secret.refreshToken)
      logger.registerSecret(secret.refreshToken)
    }
  }

  const platform = getPlatform(account.platform)
  assert.ok(platform, `未知平台: ${account.platform}`)

  const adapter = new WorkBuddyAdapter(platform.config, {
    accountId: account.id,
    logger
  })
  // Verify direct inference without waiting on upstream catalog fetches
  adapter.catalog = []
  adapter.catalogAt = Date.now()

  logger.info(`adapter 实例化成功（模式: ${MOCK_MODE ? 'mock' : 'live'}，平台: ${platform.id}，账号: ${account.id}，模型: ${model}）`)

  const startedAt = Date.now()
  const chunks = []
  let text = ''
  let reasoning = ''

  for await (const chunk of adapter.stream({
    model,
    system: 'You are a helpful assistant.',
    messages: [{ role: 'user', content: [{ type: 'text', text: '请只回复两个字：你好' }] }],
    tools: [],
    signal: AbortSignal.timeout(30_000)
  })) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta') text += chunk.text ?? ''
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text ?? ''
    if (chunks.length <= 5 || chunk.type === 'usage' || chunk.type === 'finish') {
      logger.info(`chunk[${chunks.length - 1}]: ${JSON.stringify({
        type: chunk.type,
        ...(chunk.type === 'text-delta' ? { text: chunk.text } : {}),
        ...(chunk.type === 'usage' ? { usage: chunk.usage } : {}),
        ...(chunk.type === 'finish' ? { reason: chunk.reason } : {})
      })}`)
    }
  }

  const elapsedMs = Date.now() - startedAt
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.ok(finish !== undefined, '响应未收到 finish 帧')
  assert.equal(finish.reason?.kind, 'stop', `预期 finish.reason.kind=stop，实际: ${JSON.stringify(finish.reason)}`)
  assert.ok(text.trim().length > 0, '模型未返回任何正文文本')

  const summaryLines = [
    `✅ 成功！用时 ${elapsedMs}ms，收到 ${chunks.length} 个 chunk`,
    `   文本: ${JSON.stringify(redactSecrets(text.trim(), registeredSecrets))}`,
    ...(reasoning.trim().length > 0 ? [`   思考长度: ${reasoning.trim().length} 字符`] : [])
  ]
  for (const line of summaryLines) console.log(line)

  assertNoTokenLeak(registeredSecrets, [
    ...capturedLogs.map((entry) => entry.message),
    ...summaryLines,
    text,
    reasoning
  ])
  console.log('✅ 安全自检通过：全部日志与输出无任何 token 明文。')
} catch (error) {
  const message = redactSecrets(error instanceof Error ? error.message : String(error), registeredSecrets)
  logger.error(`验证失败: ${message}`)
  process.exitCode = 1
} finally {
  await awaitPendingRefreshes().catch(() => {})
  globalThis.fetch = originalFetch
  if (MOCK_MODE) {
    if (previousHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = previousHome
    if (tempHome !== undefined) {
      rmSync(tempHome, { recursive: true, force: true })
    }
  }
}
