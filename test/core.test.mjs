import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  formatWhen,
  localDayKey,
  msUntilNextMidnight,
  readString,
  requestJson,
  responseCode,
  responseData,
  responseMessage,
  tokenExpiryMs,
  tokenNickname
} from '#core/http/client'
import { createLogger, redactSecrets } from '#core/logger'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

function listTextFiles(dir, exts) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) files.push(...listTextFiles(full, exts))
    else if (exts.some((ext) => entry.endsWith(ext))) files.push(full)
  }
  return files
}

function listJsFiles(dir) {
  return listTextFiles(dir, ['.js', '.mjs'])
}

test('core/http envelope and JWT helpers normalize payloads cleanly', () => {
  assert.equal(responseCode({ code: 0 }), 0)
  assert.equal(responseCode({ code: 14018 }), 14018)
  assert.equal(responseCode(null), undefined)
  assert.equal(responseCode({}), undefined)

  assert.equal(responseMessage({ message: 'direct' }), 'direct')
  assert.equal(responseMessage({ msg: 'fallback' }), 'fallback')
  assert.equal(responseMessage({ displayMsg: { zh: '中文错误' } }), '中文错误')
  assert.equal(responseMessage(null), '')

  assert.deepEqual(responseData({ data: { a: 1 } }), { a: 1 })
  assert.equal(responseData({ data: null }), undefined)
  assert.equal(readString({ n: 42 }, 'n'), '42')
  assert.equal(readString({}, 'missing'), '')

  const payload = Buffer.from(JSON.stringify({ exp: 1800000000, nickname: 'LinkTest' })).toString('base64url')
  const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig1234567890`
  assert.equal(tokenExpiryMs(fakeJwt), 1800000000 * 1000)
  assert.equal(tokenNickname(fakeJwt), 'LinkTest')

  assert.match(localDayKey(new Date('2026-12-07T08:00:00+08:00')), /^\d{4}-\d{2}-\d{2}$/)
  const untilMidnight = msUntilNextMidnight(new Date(2026, 11, 7, 23, 59, 0, 0))
  assert.equal(untilMidnight, 60_000)
  assert.equal(formatWhen(0), '未知')
})

test('core/http requestJson handles JSON and non-JSON error responses', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
    const okRes = await requestJson('POST', 'https://example.invalid/api', {}, { body: '{}' })
    assert.equal(okRes.status, 200)
    assert.deepEqual(okRes.json, { code: 0, data: { ok: true } })

    globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })
    const htmlRes = await requestJson('GET', 'https://example.invalid/api', {})
    assert.equal(htmlRes.status, 502)
    assert.equal(htmlRes.json, null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('core/logger redacts Bearer tokens, JWTs, API keys, JSON secrets, and registered opaques', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  const opaque = 'super_secret_opaque_refresh_token_98765'
  const entries = []
  const logger = createLogger({
    prefix: '[test]',
    level: 'info',
    sink: (entry) => entries.push(entry)
  })
  logger.registerSecret(opaque)

  logger.debug('should be filtered out')
  logger.info(`Authorization: Bearer ${jwt}`)
  logger.warn(`raw jwt=${jwt} key=sk-local-abcdef1234567890 opaque=${opaque}`)
  logger.error(JSON.stringify({ accessToken: 'tok_abcdef123456', refreshToken: 'ref_abcdef123456' }))

  const child = logger.child('sub')
  child.info(`child opaque=${opaque}`)

  assert.equal(entries.length, 4)
  for (const entry of entries) {
    assert.ok(!entry.message.includes(jwt), 'JWT must never appear in logs')
    assert.ok(!entry.message.includes(opaque), 'Registered opaque secret must never appear in logs')
    assert.ok(!entry.message.includes('sk-local-abcdef1234567890'), 'API key must never appear in logs')
    assert.ok(!entry.message.includes('tok_abcdef123456'), 'JSON accessToken must never appear in logs')
    assert.ok(!entry.message.includes('ref_abcdef123456'), 'JSON refreshToken must never appear in logs')
  }
  assert.match(entries[3].message, /\[test\]\[sub\]/)
  assert.equal(redactSecrets('plain safe message'), 'plain safe message')
})

test('architecture invariant: src/core never imports platforms, gateway, web, or desktop', () => {
  const coreFiles = listJsFiles(join(ROOT_DIR, 'src', 'core'))
  assert.ok(coreFiles.length >= 2)
  const forbiddenTarget = '(?:#platforms\\/|#gateway\\/|#web\\/|#desktop\\/|\\.\\.\\/[^\'\"`\\s]*(?:platforms|gateway|web|desktop))'
  const forbiddenStatic = new RegExp(`(?:from|import)\\s+['\"\`]${forbiddenTarget}`)
  const forbiddenDynamic = new RegExp(`import\\s*\\(\\s*['\"\`]${forbiddenTarget}`)
  for (const file of coreFiles) {
    const content = readFileSync(file, 'utf8')
    assert.ok(!forbiddenStatic.test(content), `Forbidden static cross-layer import found in ${file}`)
    assert.ok(!forbiddenDynamic.test(content), `Forbidden dynamic cross-layer import found in ${file}`)
  }
})

test('engineering invariant: UTF-8 without BOM and LF-only line endings across src, desktop, test, scripts, and docs', () => {
  const docsFiles = readdirSync(join(ROOT_DIR, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(ROOT_DIR, 'docs', name))
  const desktopFiles = listTextFiles(join(ROOT_DIR, 'desktop'), ['.ps1', '.vbs'])
  const targets = [
    ...listTextFiles(join(ROOT_DIR, 'src'), ['.js', '.mjs', '.html', '.css']),
    ...desktopFiles,
    ...listJsFiles(join(ROOT_DIR, 'test')),
    ...listJsFiles(join(ROOT_DIR, 'scripts')),
    ...docsFiles
  ]
  assert.ok(docsFiles.length >= 2, 'Expected docs markdown files')
  assert.ok(desktopFiles.length >= 2, 'Expected desktop launcher files')
  for (const file of targets) {
    assert.ok(existsSync(file), `Expected file to exist: ${file}`)
    const buf = readFileSync(file)
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    assert.equal(hasBom, false, `UTF-8 BOM detected in ${file}`)
    assert.equal(buf.includes(0x0d), false, `CRLF (\\r) detected in ${file}`)
  }
})

test('engineering invariant: zero third-party deps, no wire.js, zero DSH refs, and zero external absolute paths across src and scripts', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies, undefined, 'package.json must not declare dependencies')
  assert.equal(pkg.devDependencies, undefined, 'package.json must not declare devDependencies')
  assert.equal(existsSync(join(ROOT_DIR, 'node_modules')), false, 'node_modules must not exist')

  const srcFiles = listJsFiles(join(ROOT_DIR, 'src'))
  const scriptFiles = listJsFiles(join(ROOT_DIR, 'scripts'))
  assert.ok(srcFiles.length >= 10, 'Expected src/ JS modules')
  assert.ok(scriptFiles.length >= 1, 'Expected scripts/ JS/MJS modules')

  for (const file of srcFiles) {
    assert.notEqual(basename(file), 'wire.js', `Forbidden wire.js found at ${file}`)
  }

  const dshRefRe = /(?:DSH_HOME|dsh-workbuddy|['"`~\\/]\.dsh\b)/
  const winAbsPathRe = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\/|\\\\|\\(?![nrt0bfvxu'"\\]))/
  const posixAbsPathRe = /(?:^|['"`\s])\/(?:Users|home|root)\/[^\s'"`]+/

  // Verify static guard regexes do not produce false positives on URLs or string escapes
  for (const safeSample of [
    'https://www.workbuddy.cn/api',
    'http://127.0.0.1:3399/v1',
    '`got:\\n${out}`',
    '`Incomplete draft:\\n${text}`',
    'c:\\t\\r\\n'
  ]) {
    assert.equal(winAbsPathRe.test(safeSample), false, `False positive on safe sample: ${safeSample}`)
    assert.equal(posixAbsPathRe.test(safeSample), false, `False positive on safe sample: ${safeSample}`)
  }
  assert.equal(winAbsPathRe.test('C:\\Users\\Alice\\file.js'), true)
  assert.equal(winAbsPathRe.test('E:/1/dsh-workbuddy-dev/src'), true)
  assert.equal(posixAbsPathRe.test('"/Users/alice/.dsh"'), true)
  assert.equal(posixAbsPathRe.test("'/home/bob/work'"), true)

  const desktopFiles = listTextFiles(join(ROOT_DIR, 'desktop'), ['.ps1', '.vbs'])
  for (const file of [...srcFiles, ...scriptFiles, ...desktopFiles]) {
    const content = readFileSync(file, 'utf8')
    assert.equal(dshRefRe.test(content), false, `Forbidden DSH reference found in ${file}`)
    assert.equal(winAbsPathRe.test(content), false, `Forbidden Windows absolute path found in ${file}`)
    assert.equal(posixAbsPathRe.test(content), false, `Forbidden POSIX home/system path found in ${file}`)
  }
})
