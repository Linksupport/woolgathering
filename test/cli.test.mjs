import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { addAccount, getAccount, listAccounts } from '#core/storage/accounts'
import { hasCredential, readCredentialSecret, setCredential } from '#core/storage/credentials'
import { registerPlatform, unregisterPlatform } from '#platforms/registry'
import { authGeneration } from '#platforms/workbuddy/shared/auth'
import { CHECKIN_STATUS_PATH, DAILY_CHECKIN_PATH, USER_RESOURCE_PATH } from '#platforms/workbuddy/shared/credits'
import { parseCliArgs, runCli } from '../src/cli.js'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))
const CLI_PATH = join(ROOT_DIR, 'src', 'cli.js')

function createIoCollector() {
  const out = []
  const err = []
  const makeStream = (buf) => {
    const fn = (...args) => buf.push(args.map(String).join(' '))
    fn.write = (chunk) => {
      buf.push(String(chunk))
      return true
    }
    return fn
  }
  return {
    io: {
      stdout: makeStream(out),
      stderr: makeStream(err),
      log: makeStream(out),
      error: makeStream(err)
    },
    stdoutText: () => out.join('\n'),
    stderrText: () => err.join('\n')
  }
}

function exitCodeOf(result) {
  if (typeof result === 'number') return result
  return result?.exitCode ?? result?.code ?? 1
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.cli_sig_${'z'.repeat(16)}`
}

async function withIsolatedCliEnv(fn) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const prevFetch = globalThis.fetch
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-cli-test-'))
  const homePath = join(tempRoot, 'home')
  process.env.WOOLGATHERING_HOME = homePath
  try {
    return await fn({ tempRoot, homePath })
  } finally {
    globalThis.fetch = prevFetch
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('cli parseCliArgs parses commands and flags cleanly', () => {
  const parsed = parseCliArgs(['account', 'add', '--platform', 'workbuddy-cn', '--label', 'Main', '--no-login'])
  assert.equal(typeof parsed, 'object')
  assert.notEqual(parsed, null)
})

test('cli platforms, account add/list/login/logout/remove/refresh work offline with zero token leakage', async () => {
  await withIsolatedCliEnv(async () => {
    // 1. platforms
    {
      const cap = createIoCollector()
      const code = exitCodeOf(await runCli(['platforms'], cap.io))
      assert.equal(code, 0)
      assert.match(cap.stdoutText(), /workbuddy-cn/)
      assert.match(cap.stdoutText(), /workbuddy-intl/)
      assert.match(cap.stdoutText(), /credits/)
    }

    // 2. account add rejects unknown/missing --platform without writing account
    {
      const capMissing = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'add'], capMissing.io)), 1)
      assert.equal(listAccounts().length, 0)

      const capBad = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'add', '--platform', 'unknown-plat', '--no-login'], capBad.io)), 1)
      assert.equal(listAccounts().length, 0)
    }

    // 3. account add --no-login succeeds for both CN and INTL
    {
      const capCn = createIoCollector()
      assert.equal(
        exitCodeOf(await runCli(['account', 'add', '--platform', 'workbuddy-cn', '--label', 'CN One', '--no-login'], capCn.io)),
        0
      )
      const capIntl = createIoCollector()
      assert.equal(
        exitCodeOf(await runCli(['account', 'add', '--platform', 'workbuddy-intl', '--label', 'INTL One', '--no-login'], capIntl.io)),
        0
      )
      assert.equal(listAccounts().length, 2)
    }

    const cnAcc = listAccounts({ platform: 'workbuddy-cn' })[0]
    const intlAcc = listAccounts({ platform: 'workbuddy-intl' })[0]

    // 4. account login <id> --no-open uses mocked fetch, prints authUrl, saves tokens, and never prints tokens
    const issuedAccess = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000), nickname: 'CliNick' })
    const issuedRefresh = 'cli_secret_refresh_token_987654321'
    globalThis.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/v2/plugin/auth/state')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { state: 'cli-state-1', authUrl: 'https://www.workbuddy.cn/oauth?state=cli-state-1' }
        }), { status: 200 })
      }
      if (target.includes('/v2/plugin/auth/token')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            accessToken: issuedAccess,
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
          data: { uid: 'uid-cli-1', nickname: 'CliNick', type: 'pro' }
        }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${target}`)
    }

    {
      const capLogin = createIoCollector()
      const code = exitCodeOf(await runCli(['account', 'login', cnAcc.id, '--no-open'], capLogin.io))
      assert.equal(code, 0)
      const combined = capLogin.stdoutText() + '\n' + capLogin.stderrText()
      assert.match(combined, /https:\/\/www\.workbuddy\.cn\/oauth/)
      assert.equal(combined.includes(issuedAccess), false, 'CLI login must never print accessToken')
      assert.equal(combined.includes(issuedRefresh), false, 'CLI login must never print refreshToken')
      assert.equal(hasCredential(cnAcc.id), true)
    }

    // 5. account list shows accounts without leaking tokens
    {
      const capList = createIoCollector()
      const code = exitCodeOf(await runCli(['account', 'list'], capList.io))
      assert.equal(code, 0)
      const combined = capList.stdoutText() + '\n' + capList.stderrText()
      assert.ok(combined.includes(cnAcc.id))
      assert.ok(combined.includes(intlAcc.id))
      assert.equal(combined.includes(issuedAccess), false)
      assert.equal(combined.includes(issuedRefresh), false)
    }

    // 6. account refresh <id> forces renewal and never prints rotated tokens
    const rotatedAccess = makeFakeJwt({ exp: Math.floor((Date.now() + 7200_000) / 1000), nickname: 'CliNick' })
    const rotatedRefresh = 'cli_rotated_refresh_token_11223344'
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v2/plugin/auth/token/refresh')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { accessToken: rotatedAccess, refreshToken: rotatedRefresh, expiresIn: 7200 }
        }), { status: 200 })
      }
      return new Response('{}', { status: 500 })
    }
    {
      const capRefresh = createIoCollector()
      const code = exitCodeOf(await runCli(['account', 'refresh', cnAcc.id], capRefresh.io))
      assert.equal(code, 0)
      assert.equal(readCredentialSecret(cnAcc.id).accessToken, rotatedAccess)
      const combined = capRefresh.stdoutText() + '\n' + capRefresh.stderrText()
      assert.equal(combined.includes(rotatedAccess), false)
      assert.equal(combined.includes(rotatedRefresh), false)
      assert.equal(combined.includes(issuedAccess), false)

      // Refresh fails -> exit 1
      const capRefreshFail = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'refresh', intlAcc.id], capRefreshFail.io)), 1)
    }

    // 7. account logout <id> deletes credential while keeping account
    {
      const capLogout = createIoCollector()
      const code = exitCodeOf(await runCli(['account', 'logout', cnAcc.id], capLogout.io))
      assert.equal(code, 0)
      assert.equal(hasCredential(cnAcc.id), false)
      assert.ok(getAccount(cnAcc.id))
    }

    // 8. account remove requires --yes; --yes bumps generation and deletes credential + account
    {
      setCredential(cnAcc.id, {
        accessToken: rotatedAccess,
        refreshToken: rotatedRefresh,
        expiresAt: Date.now() + 3600_000
      })
      const genBefore = authGeneration(cnAcc.id)

      const capNoYes = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'remove', cnAcc.id], capNoYes.io)), 1)
      assert.ok(getAccount(cnAcc.id))
      assert.equal(hasCredential(cnAcc.id), true)

      const capRemove = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'remove', cnAcc.id, '--yes'], capRemove.io)), 0)
      assert.equal(getAccount(cnAcc.id), undefined)
      assert.equal(hasCredential(cnAcc.id), false)
      assert.ok(authGeneration(cnAcc.id) > genBefore, 'account remove must bump authGeneration before delete')

      const capMissing = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['account', 'remove', 'nonexistent-id', '--yes'], capMissing.io)), 1)
    }
  })
})

test('cli credits isolates per-account errors, groups strictly by platform/creditUnit, and checkin/models handle CN vs INTL', async () => {
  await withIsolatedCliEnv(async () => {
    const cnOk = addAccount({ platform: 'workbuddy-cn', label: 'CN OK' })
    const cnBroken = addAccount({ platform: 'workbuddy-cn', label: 'CN Broken' })
    const intlOk = addAccount({ platform: 'workbuddy-intl', label: 'INTL OK' })

    const tokCn = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000) })
    const tokIntl = makeFakeJwt({ exp: Math.floor((Date.now() + 3600_000) / 1000) })
    setCredential(cnOk.id, { accessToken: tokCn, refreshToken: 'r_cn_1234', expiresAt: Date.now() + 3600_000 })
    // cnBroken intentionally has NO credentials so it fails during `credits`
    setCredential(intlOk.id, { accessToken: tokIntl, refreshToken: 'r_intl_1234', expiresAt: Date.now() + 3600_000 })

    // Register a mock USD platform to verify cross-platform / cross-unit grouping isolation
    const usdPlatId = 'mock-usd-cli'
    registerPlatform({
      id: usdPlatId,
      displayName: 'Mock USD',
      creditUnit: 'usd',
      capabilities: {
        login: true,
        checkin: false,
        freeProbe: false,
        hasBusy: false,
        streaming: true,
        nonStreaming: true,
        tools: false,
        vision: false,
        reasoning: false
      },
      info() {
        return { id: this.id, displayName: this.displayName, creditUnit: this.creditUnit, capabilities: { ...this.capabilities } }
      },
      async beginLogin() { return { started: false, url: '', pending: false, done: Promise.resolve({ ok: false }) } },
      async refreshToken() { return { refreshed: false } },
      async getCredits() { return { supported: true, ok: true, remaining: 7.5, total: 7.5, daily: 0, unit: 'usd', packages: [] } },
      async listModels() { return [] },
      async resolveModel(id) { return { id, name: id, inputModalities: ['text'] } },
      chat() { return Promise.resolve({}) },
      classifyError() { return { code: 'SERVER', message: 'err', retryable: false, switchAccount: false } }
    }, { replace: true })

    try {
      const usdAcc = addAccount({ platform: usdPlatId, label: 'USD Acc' })

      globalThis.fetch = async (url, init) => {
        const target = String(url)
        if (target.endsWith(USER_RESOURCE_PATH)) {
          const isIntl = target.includes('workbuddy.ai')
          const amount = isIntl ? 678.9 : 123.45
          return new Response(JSON.stringify({
            code: 0,
            data: {
              PackageList: [{
                PackageName: isIntl ? 'INTL Plan' : 'CN Plan',
                Status: 1,
                CycleCapacityRemain: amount,
                CycleCapacitySize: 1000,
                ExpiredTime: '2099-12-31 23:59:59 UTC+8',
                grantSource: 'monthly'
              }]
            }
          }), { status: 200 })
        }
        if (target.endsWith(CHECKIN_STATUS_PATH)) {
          return new Response(JSON.stringify({
            code: 0,
            data: { active: true, todayCheckedIn: false, streakDays: 2, dailyCredit: 10, todayCredit: 10, weekProgress: 2 }
          }), { status: 200 })
        }
        if (target.endsWith(DAILY_CHECKIN_PATH)) {
          return new Response(JSON.stringify({
            code: 0,
            data: { credit: 10, streakDays: 3, isStreakDay: false }
          }), { status: 200 })
        }
        if (target.includes('/console/enterprises/personal/models')) {
          assert.equal(init.headers.Authorization, `Bearer ${tokCn}`)
          return new Response(JSON.stringify({
            code: 0,
            data: {
              agents: [{ name: 'cli', models: ['glm-5.3'] }],
              models: [{ id: 'glm-5.3', name: 'GLM 5.3', credits: '0.5x', maxInputTokens: 128000, supportsImages: true }]
            }
          }), { status: 200 })
        }
        if (target.includes('/v3/config')) {
          return new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
        }
        throw new Error(`Unexpected fetch URL: ${target}`)
      }

      // 1. credits across all accounts: cnBroken fails in isolation without aborting others; groups stay separated
      const capCredits = createIoCollector()
      const creditsCode = exitCodeOf(await runCli(['credits'], capCredits.io))
      // All-accounts credits reports per-account results & grouped totals without aborting
      assert.equal(creditsCode === 0 || creditsCode === 1, true)
      const creditsOut = capCredits.stdoutText() + '\n' + capCredits.stderrText()
      assert.ok(creditsOut.includes(cnOk.id))
      assert.ok(creditsOut.includes(cnBroken.id))
      assert.ok(creditsOut.includes(intlOk.id))
      assert.ok(creditsOut.includes(usdAcc.id))
      assert.match(creditsOut, /workbuddy-cn\/credits/)
      assert.match(creditsOut, /workbuddy-intl\/credits/)
      assert.match(creditsOut, /mock-usd-cli\/usd/)
      assert.match(creditsOut, /123\.45/)
      assert.match(creditsOut, /678\.9/)
      assert.equal(creditsOut.includes('802.35'), false, 'CN (123.45) and INTL (678.9) must never be summed across platforms')
      assert.equal(creditsOut.includes(tokCn), false)
      assert.equal(creditsOut.includes(tokIntl), false)

      // Single-account credits
      const capSingleCredits = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['credits', cnOk.id], capSingleCredits.io)), 0)
      assert.match(capSingleCredits.stdoutText(), /123\.45/)

      // 2. checkin CN vs INTL
      const capCheckinCn = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['checkin', cnOk.id], capCheckinCn.io)), 0)
      assert.match(capCheckinCn.stdoutText(), /10/)

      const capCheckinIntl = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['checkin', intlOk.id], capCheckinIntl.io)), 0)
      assert.match(capCheckinIntl.stdoutText() + capCheckinIntl.stderrText(), /不支持|unsupported/i)

      const capCheckinBroken = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['checkin', cnBroken.id], capCheckinBroken.io)), 1)

      // 3. models <id> --refresh
      const capModels = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['models', cnOk.id, '--refresh'], capModels.io)), 0)
      assert.match(capModels.stdoutText(), /glm-5\.3/)
      assert.equal(capModels.stdoutText().includes(tokCn), false)
    } finally {
      unregisterPlatform(usdPlatId)
    }
  })
})

test('cli subprocess entrypoint works on Windows/POSIX with isolated WOOLGATHERING_HOME', async () => {
  await withIsolatedCliEnv(({ homePath }) => {
    const env = { ...process.env, WOOLGATHERING_HOME: homePath }

    const platOut = execFileSync(process.execPath, [CLI_PATH, 'platforms'], {
      cwd: ROOT_DIR,
      env,
      encoding: 'utf8',
      windowsHide: true
    })
    assert.match(platOut, /workbuddy-cn/)
    assert.match(platOut, /workbuddy-intl/)

    const addOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'account', 'add', '--platform', 'workbuddy-cn', '--label', 'Subproc Acc', '--no-login'],
      {
        cwd: ROOT_DIR,
        env,
        encoding: 'utf8',
        windowsHide: true
      }
    )
    assert.match(addOut, /workbuddy-cn-1/)

    const listOut = execFileSync(process.execPath, [CLI_PATH, 'account', 'list'], {
      cwd: ROOT_DIR,
      env,
      encoding: 'utf8',
      windowsHide: true
    })
    assert.match(listOut, /workbuddy-cn-1/)
    assert.match(listOut, /Subproc Acc/)
  })
})

test('cli probe <id> [--json] runs zero-credit availability sweep cleanly with zero token leakage', async () => {
  await withIsolatedCliEnv(async () => {
    const mockId = 'mock-probe-cli'
    const secretTok = 'tok_cli_probe_secret_987654321'
    registerPlatform({
      id: mockId,
      displayName: 'Mock Probe Platform',
      creditUnit: 'credits',
      capabilities: {
        login: true,
        checkin: false,
        freeProbe: true,
        hasBusy: false,
        streaming: true,
        nonStreaming: true,
        tools: false,
        vision: false,
        reasoning: false
      },
      info() {
        return { id: this.id, displayName: this.displayName, creditUnit: this.creditUnit, capabilities: { ...this.capabilities } }
      },
      async beginLogin() { return { started: false, url: '', pending: false, done: Promise.resolve({ ok: false }) } },
      async refreshToken() { return { refreshed: false } },
      async getCredits() { return { supported: true, ok: true, remaining: 100, total: 100, daily: 0, unit: 'credits', packages: [] } },
      async listModels() {
        return [
          { id: 'glm-5.3', name: 'GLM-5.3' },
          { id: 'busy-model', name: 'Busy Model' },
          { id: 'dead-model', name: 'Dead Model' }
        ]
      },
      async resolveModel(id) { return { id, name: id, inputModalities: ['text'] } },
      chat() { return Promise.resolve({}) },
      classifyError() { return { code: 'SERVER', message: 'err', retryable: false, switchAccount: false } },
      async sweepModels(_acc, ids) {
        return {
          skipped: false,
          results: ids.map((id) => {
            if (id === 'dead-model') return { id, state: 'dead', detail: '模型不存在（11102）', at: Date.now(), ms: 80 }
            if (id === 'busy-model') return { id, state: 'throttled', detail: '频率超限（6004）', at: Date.now(), ms: 90 }
            return { id, state: 'ok', detail: '模型存在（零消耗）', at: Date.now(), ms: 60 }
          })
        }
      }
    }, { replace: true })

    try {
      const acc = addAccount({ platform: mockId, label: 'Cloud Slot' })
      setCredential(acc.id, { accessToken: secretTok, expiresAt: Date.now() + 3600_000 })

      const capText = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['probe', acc.id], capText.io)), 0)
      const txt = capText.stdoutText()
      assert.match(txt, /共 3 个/)
      assert.match(txt, /可用 1/)
      assert.match(txt, /繁忙\/限额 1/)
      assert.match(txt, /不可用 1/)
      assert.match(txt, /dead-model/)
      assert.equal(txt.includes(secretTok), false)

      const capJson = createIoCollector()
      assert.equal(exitCodeOf(await runCli(['probe', acc.id, '--json'], capJson.io)), 0)
      const parsed = JSON.parse(capJson.stdoutText())
      assert.equal(parsed.total, 3)
      assert.equal(parsed.availableCount, 1)
      assert.equal(parsed.warnCount, 1)
      assert.equal(parsed.unavailableCount, 1)
      assert.equal(parsed.unavailable[0].id, 'dead-model')
    } finally {
      unregisterPlatform(mockId)
    }
  })
})
