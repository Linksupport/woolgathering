#!/usr/bin/env node
/**
 * Stage 0 standalone local feasibility probe for Croli.
 *
 * Strictly isolated from woolgathering's core/pool/gateway/UI code:
 * - Zero third-party dependencies (Node.js built-ins only).
 * - Strict *.croli.net HTTPS origin guard with `redirect: 'error'`.
 * - NEVER touches official Croli desktop auth.json or OS credential stores.
 * - Generates a dedicated ECDSA P-256 device keypair stored only in
 *   `<WOOLGATHERING_HOME>/croli-stage0-probe.json` (0600 + Windows SID ACL).
 * - Redacts JWTs, csk_ keys, refresh tokens, and PEM keys from all output.
 *
 * Usage:
 *   node scripts/verify-croli.mjs --selftest
 *   node scripts/verify-croli.mjs all [--no-open] [--model <id>]
 *   node scripts/verify-croli.mjs login [--no-open] [--manual]
 *   node scripts/verify-croli.mjs probe
 *   node scripts/verify-croli.mjs chat [--model <id>]
 *   node scripts/verify-croli.mjs checkin
 *   node scripts/verify-croli.mjs reset
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const CLERK_CLIENT_ID = 'znV4SkcUsY1AektQ'
const CLERK_SCOPE = 'profile email offline_access'
const CLERK_AUTHORIZE_URL = 'https://clerk.croli.net/oauth/authorize'
const CLERK_TOKEN_URL = 'https://clerk.croli.net/oauth/token'
const CLERK_USERINFO_URL = 'https://clerk.croli.net/oauth/userinfo'

const DEVICE_CHALLENGE_URL = 'https://api.croli.net/relay/api/device/challenge'
const DEVICE_REGISTER_URL = 'https://api.croli.net/relay/api/device/register'
const RELAY_SEARCH_URL = 'https://api.croli.net/relay/api/relay/search'

const GATEWAY_BASE_URL = 'https://ds.croli.net/v1'
const CREDITS_BALANCE_URL = 'https://ds.croli.net/credits/v1/account/balance'
const OPS_HOME_URL = 'https://ds.croli.net/credits/v1/ops/home'
const OPS_CHECKIN_URL = 'https://ds.croli.net/credits/v1/ops/checkin'

const ALLOWED_HOSTS = new Set(['clerk.croli.net', 'api.croli.net', 'ds.croli.net'])
const OAUTH_TIMEOUT_MS = 10 * 60_000
const HTTP_TIMEOUT_MS = 30_000
const CHAT_TIMEOUT_MS = 90_000

const runtimeSecrets = new Set()

function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 8) {
    runtimeSecrets.add(value)
  }
}

function redact(input) {
  let out = String(input ?? '')
  for (const s of runtimeSecrets) {
    if (s.length >= 8 && out.includes(s)) {
      out = out.split(s).join('[REDACTED]')
    }
  }
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PEM]')
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
  out = out.replace(/\bcsk_[A-Za-z0-9_-]{8,}\b/g, 'csk_[REDACTED]')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]')
  out = out.replace(/("(?:access_token|refresh_token|accessToken|refreshToken|privateKeyPem|sk|apiKey)"\s*:\s*")([^"]{6,})(")/gi, '$1[REDACTED]$3')
  return out
}

function logInfo(msg) {
  console.log(redact(`[croli-probe] ${msg}`))
}

function logWarn(msg) {
  console.warn(redact(`[croli-probe] WARN: ${msg}`))
}

function logErr(msg) {
  console.error(redact(`[croli-probe] ERROR: ${msg}`))
}

function defaultUserAgent(env = process.env) {
  const override = String(env?.CROLI_USER_AGENT ?? '').trim()
  if (override && !/[\u0000-\u001f\u007f]/.test(override)) return override
  const platformPart = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64'
  return `Mozilla/5.0 (${platformPart}) AppleWebKit/537.36 (KHTML, like Gecko) Croli/0.0.21 Chrome/152.0.7977.54 Electron/44.0.0 Safari/537.36`
}

/**
 * Strict origin guard: only allow https:// to known *.croli.net hosts.
 */
export function assertCroliOrigin(rawUrl) {
  let url
  try {
    url = new URL(String(rawUrl ?? ''))
  } catch {
    throw new Error(`Invalid URL blocked by origin guard: ${redact(rawUrl)}`)
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || (!ALLOWED_HOSTS.has(host) && !host.endsWith('.croli.net'))) {
    throw new Error(`Blocked outbound request to non-croli origin: ${url.origin}`)
  }
  return url
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function stateFilePath() {
  const home = String(process.env.WOOLGATHERING_HOME ?? '').trim() || path.join(os.homedir(), '.woolgathering')
  return path.join(home, 'croli-stage0-probe.json')
}

function hardenFileAcl(filePath) {
  if (process.platform !== 'win32') return
  try {
    const sidOut = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 5000 })
    const match = /"(S-1-[0-9-]+)"/.exec(sidOut)
    if (!match) return
    const sid = match[1]
    execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `*${sid}:(R,W)`], {
      stdio: 'ignore',
      timeout: 5000
    })
  } catch {
    // Best-effort hardening on Windows; ignore if icacls is unavailable.
  }
}

function loadState() {
  const file = stateFilePath()
  if (!existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.accessToken) registerSecret(data.accessToken)
    if (data?.refreshToken) registerSecret(data.refreshToken)
    if (data?.apiKey) registerSecret(data.apiKey)
    if (data?.device?.privateKeyPem) registerSecret(data.device.privateKeyPem)
    return data
  } catch {
    return null
  }
}

function saveState(state) {
  const file = stateFilePath()
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, encoding: 'utf8' })
  renameSync(tmp, file)
  hardenFileAcl(file)
  if (state?.accessToken) registerSecret(state.accessToken)
  if (state?.refreshToken) registerSecret(state.refreshToken)
  if (state?.apiKey) registerSecret(state.apiKey)
  if (state?.device?.privateKeyPem) registerSecret(state.device.privateKeyPem)
}

function decodeJwtPayload(token) {
  try {
    const seg = String(token ?? '').split('.')[1]
    if (!seg) return {}
    const parsed = JSON.parse(Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function createDeviceIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const jwk = publicKey.export({ format: 'jwk' })
  const uncompressedPoint = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ])
  const publicKeyB64Url = uncompressedPoint.toString('base64url')
  const deviceId = sha256Hex(uncompressedPoint)
  const host = os.hostname() || 'local'
  const machineHash = sha256Hex(`woolgathering|${host}|${publicKeyB64Url}`)
  registerSecret(privateKeyPem)
  return {
    privateKeyPem,
    publicKey: publicKeyB64Url,
    deviceId,
    machineHash,
    deviceName: `${host} - woolgathering-probe`,
    deviceModel: `woolgathering (${os.type()} ${os.release()}; ${os.arch()})`,
    registered: false,
    createdAt: new Date().toISOString()
  }
}

function keyObjectFromDevice(device) {
  return crypto.createPrivateKey(device.privateKeyPem)
}

export function signDeviceRegisterChallenge({ device, challenge }) {
  const canonical = `croli-device-register\n${challenge}\n${device.machineHash}`
  const signature = crypto.sign('sha256', Buffer.from(canonical, 'utf8'), {
    key: keyObjectFromDevice(device),
    dsaEncoding: 'der'
  }).toString('base64url')
  return { canonical, signature }
}

export function buildDeviceSignHeaders({
  device,
  apiKey,
  method,
  url,
  body,
  now = Date.now,
  nonce = () => crypto.randomBytes(16).toString('hex')
}) {
  const parsed = assertCroliOrigin(url)
  const timestamp = String(Math.floor(now() / 1000))
  const nonceHex = nonce()
  const bodyBytes = body == null
    ? Buffer.alloc(0)
    : typeof body === 'string'
      ? Buffer.from(body, 'utf8')
      : Buffer.from(body)
  const canonical = [
    String(method || 'POST').toUpperCase(),
    parsed.pathname,
    timestamp,
    nonceHex,
    sha256Hex(bodyBytes),
    sha256Hex(Buffer.from(String(apiKey ?? ''), 'utf8'))
  ].join('\n')
  const signature = crypto.sign('sha256', Buffer.from(canonical, 'utf8'), {
    key: keyObjectFromDevice(device),
    dsaEncoding: 'der'
  }).toString('base64url')
  return {
    headers: {
      'x-croli-device-id': device.deviceId,
      'x-croli-timestamp': timestamp,
      'x-croli-nonce': nonceHex,
      'x-croli-signature': signature
    },
    canonical
  }
}

async function croliFetch(rawUrl, options = {}) {
  const url = assertCroliOrigin(rawUrl)
  const timeoutMs = options.timeoutMs ?? HTTP_TIMEOUT_MS
  const headers = {
    'user-agent': defaultUserAgent(),
    accept: 'application/json',
    ...(options.headers ?? {})
  }
  const init = {
    method: options.method ?? 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  }
  if (options.body !== undefined) {
    init.body = options.body
  }
  const response = await fetch(url.toString(), init)
  return response
}

async function readJsonSafe(response) {
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { text, json }
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', `"${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true
      })
      child.on('error', () => {})
      child.unref()
      return true
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

export function parseCallbackInput(rawInput, expectedState) {
  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) return { ok: false, reason: 'Empty input' }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const err = u.searchParams.get('error')
      if (err) return { ok: false, reason: `OAuth error: ${err}` }
      const st = u.searchParams.get('state') || ''
      if (expectedState && st !== expectedState) {
        return { ok: false, reason: 'State mismatch in pasted callback URL' }
      }
      const code = u.searchParams.get('code') || ''
      if (!code) return { ok: false, reason: 'No code parameter in callback URL' }
      return { ok: true, code }
    } catch {
      return { ok: false, reason: 'Invalid URL' }
    }
  }
  return { ok: true, code: trimmed }
}

function promptLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer)
    })
  })
}

async function startOAuthLogin({ noOpen = false, manual = false } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const state = crypto.randomBytes(24).toString('base64url')

  let resolveCallback
  let rejectCallback
  const callbackPromise = new Promise((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })

  let settled = false
  let port = 0
  const server = http.createServer((req, res) => {
    const reply = (status, body, contentType = 'text/html; charset=utf-8') => {
      if (res.writableEnded) return
      res.writeHead(status, {
        'content-type': contentType,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'",
        connection: 'close'
      })
      res.end(body)
    }
    if (req.method !== 'GET') return reply(405, 'Method not allowed', 'text/plain; charset=utf-8')
    if (req.headers.host !== `127.0.0.1:${port}`) return reply(404, 'Not found', 'text/plain; charset=utf-8')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') return reply(404, 'Not found', 'text/plain; charset=utf-8')

    const states = url.searchParams.getAll('state')
    if (states.length !== 1 || states[0] !== state) {
      return reply(400, '<!doctype html><meta charset="utf-8"><h2>State mismatch</h2>')
    }
    const err = url.searchParams.get('error')
    if (err) {
      reply(400, `<!doctype html><meta charset="utf-8"><h2>OAuth failed: ${err}</h2>`)
      if (!settled) {
        settled = true
        rejectCallback(new Error(`OAuth returned error: ${err}`))
      }
      return
    }
    const codes = url.searchParams.getAll('code')
    if (codes.length !== 1 || !codes[0]) {
      reply(400, '<!doctype html><meta charset="utf-8"><h2>Missing authorization code</h2>')
      if (!settled) {
        settled = true
        rejectCallback(new Error('OAuth callback missing code'))
      }
      return
    }
    reply(200, '<!doctype html><meta charset="utf-8"><h2>Croli OAuth callback received</h2><p>You can close this tab and return to the terminal.</p>')
    if (!settled) {
      settled = true
      resolveCallback(codes[0])
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  port = server.address().port
  const redirectUri = `http://127.0.0.1:${port}/callback`

  const authUrl = new URL(CLERK_AUTHORIZE_URL)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', CLERK_CLIENT_ID)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', CLERK_SCOPE)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('state', state)

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true
      rejectCallback(new Error('OAuth login timed out after 10 minutes'))
    }
  }, OAUTH_TIMEOUT_MS)
  timer.unref?.()

  logInfo('请在浏览器中使用【独立测试 Croli 账号】完成授权：')
  console.log(`\n  ${authUrl.toString()}\n`)
  if (!noOpen && !manual) {
    const opened = openBrowserUrl(authUrl.toString())
    logInfo(opened ? '已尝试用默认浏览器打开授权页，等待 127.0.0.1 回调...' : '请手动复制上方链接到浏览器打开。')
  }

  let code
  try {
    if (manual) {
      const pasted = await promptLine('授权后请粘贴完整回调 URL（或直接粘贴 code）：')
      const parsed = parseCallbackInput(pasted, state)
      if (!parsed.ok) throw new Error(parsed.reason)
      code = parsed.code
    } else {
      code = await callbackPromise
    }
  } finally {
    clearTimeout(timer)
    try { server.close() } catch {}
    try { server.closeIdleConnections?.() } catch {}
  }

  logInfo('已收到授权码，正在向 clerk.croli.net 换取令牌...')
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLERK_CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier
  })
  const tokenRes = await croliFetch(CLERK_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  })
  const { json: tokenData, text: tokenText } = await readJsonSafe(tokenRes)
  if (!tokenRes.ok || !tokenData?.access_token) {
    throw new Error(`Clerk token exchange HTTP ${tokenRes.status}: ${redact(tokenText).slice(0, 240)}`)
  }

  const accessToken = String(tokenData.access_token).trim()
  const refreshToken = String(tokenData.refresh_token ?? '').trim()
  const expiresIn = Number(tokenData.expires_in)
  registerSecret(accessToken)
  registerSecret(refreshToken)

  const payload = decodeJwtPayload(accessToken)
  const uid = String(payload.sub ?? '').trim()
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : (Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0)

  let email = ''
  try {
    const infoRes = await croliFetch(CLERK_USERINFO_URL, {
      headers: { authorization: `Bearer ${accessToken}` }
    })
    const { json: info } = await readJsonSafe(infoRes)
    if (infoRes.ok && info) {
      email = String(info.email || info.email_address || '').trim()
    }
  } catch {
    // Non-fatal
  }

  logInfo(`Clerk 登录成功: uid=${uid ? `${uid.slice(0, 8)}...` : 'unknown'} email=${email ? `${email.slice(0, 3)}***` : '(none)'} expires=${expiresAt ? new Date(expiresAt).toISOString() : 'unknown'}`)
  return { uid, email, accessToken, refreshToken, expiresAt }
}

async function ensureFreshJwt(state) {
  if (!state?.accessToken) throw new Error('尚未登录，请先运行 login 或 all')
  if (state.expiresAt > Date.now() + 5 * 60_000) return state
  if (!state.refreshToken) {
    logWarn('accessToken 即将过期且缺少 refreshToken，将尝试继续使用当前令牌')
    return state
  }
  logInfo('accessToken 即将过期，正在通过 Clerk refresh_token 续期...')
  const clientId = String(decodeJwtPayload(state.accessToken)?.client_id || '').trim() || CLERK_CLIENT_ID
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: state.refreshToken
  })
  const res = await croliFetch(CLERK_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  })
  const { json, text } = await readJsonSafe(res)
  if (!res.ok || !json?.access_token) {
    throw new Error(`Clerk refresh HTTP ${res.status}: ${redact(text).slice(0, 240)}`)
  }
  state.accessToken = String(json.access_token).trim()
  if (json.refresh_token) state.refreshToken = String(json.refresh_token).trim()
  const expiresIn = Number(json.expires_in)
  state.expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? Date.now() + expiresIn * 1000
    : (Number(decodeJwtPayload(state.accessToken)?.exp) * 1000 || state.expiresAt)
  saveState(state)
  logInfo('Clerk 续期成功并已原子落盘。')
  return state
}

async function registerDevice(state) {
  if (!state.device?.privateKeyPem) {
    state.device = createDeviceIdentity()
    saveState(state)
    logInfo(`已生成独立 ECDSA P-256 设备密钥: deviceId=${state.device.deviceId.slice(0, 12)}...`)
  }
  if (state.device.registered) {
    logInfo(`复用已注册的探测设备: deviceId=${state.device.deviceId.slice(0, 12)}...`)
    return state
  }

  logInfo('正在向 api.croli.net 请求设备注册挑战 (/relay/api/device/challenge)...')
  const challengeRes = await croliFetch(DEVICE_CHALLENGE_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${state.accessToken}`,
      'content-type': 'application/json'
    },
    body: '{}'
  })
  const { json: challengeData, text: challengeText } = await readJsonSafe(challengeRes)
  const challenge = String(challengeData?.challenge ?? '').trim()
  if (!challengeRes.ok || !challenge) {
    throw new Error(`Device challenge HTTP ${challengeRes.status}: ${redact(challengeText).slice(0, 240)}`)
  }
  logInfo('设备注册挑战获取成功，正在计算 ECDSA P-256 签名并提交注册...')

  const { signature } = signDeviceRegisterChallenge({ device: state.device, challenge })
  const registerBody = {
    deviceId: state.device.deviceId,
    publicKey: state.device.publicKey,
    challenge,
    signature,
    keyStorage: 'keychain',
    machineHash: state.device.machineHash,
    deviceName: state.device.deviceName,
    deviceModel: state.device.deviceModel
  }
  const registerRes = await croliFetch(DEVICE_REGISTER_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${state.accessToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(registerBody)
  })
  const { json: regData, text: regText } = await readJsonSafe(registerRes)
  if (!registerRes.ok || regData?.success !== true) {
    throw new Error(`Device register HTTP ${registerRes.status}: ${redact(regText).slice(0, 300)}`)
  }
  state.device.registered = true
  state.device.deviceId = String(regData.deviceId || state.device.deviceId)
  state.device.registeredAt = new Date().toISOString()
  saveState(state)
  logInfo(`✅ 设备自注册成功: deviceId=${state.device.deviceId.slice(0, 12)}...`)
  return state
}

async function fetchRelayKey(state) {
  logInfo('正在调用 /relay/api/relay/search 换取网关 Key (csk_...)...')
  const res = await croliFetch(RELAY_SEARCH_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${state.accessToken}` }
  })
  const { json, text } = await readJsonSafe(res)
  if (!res.ok) {
    throw new Error(`relay/search HTTP ${res.status}: ${redact(text).slice(0, 240)}`)
  }
  const rows = Array.isArray(json?.resources)
    ? json.resources
    : Array.isArray(json?.data)
      ? json.data
      : []
  const matched = rows.find((r) => {
    const sk = String(r?.sk ?? r?.apiKey ?? '').trim()
    const ep = String(r?.url ?? r?.endpoint ?? '').replace(/\/+$/, '')
    return sk.length >= 16 && (!ep || ep === GATEWAY_BASE_URL)
  }) || rows.find((r) => String(r?.sk ?? r?.apiKey ?? '').trim().length >= 16)

  const sk = String(matched?.sk ?? matched?.apiKey ?? '').trim()
  if (!sk) {
    throw new Error(`relay/search 未找到可用网关 Key（返回 ${rows.length} 条资源）`)
  }
  registerSecret(sk)
  state.apiKey = sk
  state.baseUrl = String(matched?.url ?? matched?.endpoint ?? GATEWAY_BASE_URL).replace(/\/+$/, '')
  saveState(state)
  logInfo(`✅ 换取网关 Key 成功: baseUrl=${state.baseUrl}, relayModels=${Array.isArray(matched?.models) ? matched.models.length : 0}`)
  return state
}

async function probeModels(state) {
  const url = `${state.baseUrl || GATEWAY_BASE_URL}/models`
  const { headers: signHeaders } = buildDeviceSignHeaders({
    device: state.device,
    apiKey: state.apiKey,
    method: 'GET',
    url,
    body: null
  })
  logInfo(`正在带设备签名探测 GET ${url} ...`)
  const res = await croliFetch(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${state.apiKey}`,
      ...signHeaders
    }
  })
  const deviceAuthHeader = res.headers.get('x-croli-device-auth') || ''
  const { json, text } = await readJsonSafe(res)
  if (!res.ok) {
    throw new Error(`GET /v1/models HTTP ${res.status}${deviceAuthHeader ? ` (x-croli-device-auth=${deviceAuthHeader})` : ''}: ${redact(text).slice(0, 300)}`)
  }
  const models = Array.isArray(json?.data) ? json.data.map((m) => m?.id).filter(Boolean) : []
  logInfo(`✅ 设备门通过！GET /v1/models HTTP 200，返回 ${models.length} 个在线模型：${models.join(', ')}`)
  return models
}

async function fetchBalance(state) {
  const res = await croliFetch(CREDITS_BALANCE_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${state.accessToken}` }
  })
  const { json, text } = await readJsonSafe(res)
  if (!res.ok) {
    throw new Error(`GET balance HTTP ${res.status}: ${redact(text).slice(0, 240)}`)
  }
  const balance = Number(json?.balance)
  const trial = json?.trial?.active === true ? json.trial : null
  const trialSummary = trial
    ? ` | trial: remaining=${trial.remainingCredits}/${trial.dailyLimitCredits} (used=${trial.usedCredits})`
    : ''
  logInfo(`积分余额: balance=${balance}${trialSummary}`)
  return { balance, trial, raw: json }
}

async function runChatTests(state, preferredModel) {
  const models = await probeModels(state)
  if (models.length === 0) throw new Error('上游 /v1/models 返回空列表，无法执行对话测试')
  const model = preferredModel && models.includes(preferredModel)
    ? preferredModel
    : (models.find((m) => /flash/i.test(m)) || models[0])

  const before = await fetchBalance(state)
  const chatUrl = `${state.baseUrl || GATEWAY_BASE_URL}/chat/completions`

  // 1) Non-streaming chat
  logInfo(`--- 测试 1/2：非流式对话 (model=${model}) ---`)
  const nonStreamBody = JSON.stringify({
    model,
    stream: false,
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Reply with exactly OK' }]
  })
  const nonStreamSign = buildDeviceSignHeaders({
    device: state.device,
    apiKey: state.apiKey,
    method: 'POST',
    url: chatUrl,
    body: nonStreamBody
  })
  const nsRes = await croliFetch(chatUrl, {
    method: 'POST',
    timeoutMs: CHAT_TIMEOUT_MS,
    headers: {
      authorization: `Bearer ${state.apiKey}`,
      'content-type': 'application/json',
      ...nonStreamSign.headers
    },
    body: nonStreamBody
  })
  const nsAuthHdr = nsRes.headers.get('x-croli-device-auth') || ''
  const { json: nsJson, text: nsText } = await readJsonSafe(nsRes)
  if (!nsRes.ok) {
    throw new Error(`非流式对话 HTTP ${nsRes.status}${nsAuthHdr ? ` (x-croli-device-auth=${nsAuthHdr})` : ''}: ${redact(nsText).slice(0, 300)}`)
  }
  const nsContent = String(nsJson?.choices?.[0]?.message?.content ?? '').trim()
  const nsFinish = String(nsJson?.choices?.[0]?.finish_reason ?? '')
  logInfo(`✅ 非流式成功: finish_reason=${nsFinish}, content=${JSON.stringify(nsContent.slice(0, 100))}, usage=${JSON.stringify(nsJson?.usage ?? null)}`)

  // 2) Streaming chat
  logInfo(`--- 测试 2/2：流式 SSE 对话 (model=${model}) ---`)
  const streamBody = JSON.stringify({
    model,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Reply with exactly STREAM_OK' }]
  })
  const streamSign = buildDeviceSignHeaders({
    device: state.device,
    apiKey: state.apiKey,
    method: 'POST',
    url: chatUrl,
    body: streamBody
  })
  const stRes = await croliFetch(chatUrl, {
    method: 'POST',
    timeoutMs: CHAT_TIMEOUT_MS,
    headers: {
      authorization: `Bearer ${state.apiKey}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...streamSign.headers
    },
    body: streamBody
  })
  const stAuthHdr = stRes.headers.get('x-croli-device-auth') || ''
  if (!stRes.ok) {
    const errText = await stRes.text()
    throw new Error(`流式对话 HTTP ${stRes.status}${stAuthHdr ? ` (x-croli-device-auth=${stAuthHdr})` : ''}: ${redact(errText).slice(0, 300)}`)
  }

  const sseRaw = await stRes.text()
  let sawDone = false
  let dataLines = 0
  let assembled = ''
  let finishReason = ''
  let lastUsage = null
  for (const rawLine of sseRaw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      sawDone = true
      continue
    }
    dataLines += 1
    try {
      const chunk = JSON.parse(payload)
      const delta = chunk?.choices?.[0]?.delta
      if (typeof delta?.content === 'string') assembled += delta.content
      if (chunk?.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason
      if (chunk?.usage) lastUsage = chunk.usage
    } catch {
      // ignore non-json SSE data
    }
  }
  logInfo(`✅ 流式成功: chunks=${dataLines}, sawDone=${sawDone}, finish_reason=${finishReason}, content=${JSON.stringify(assembled.trim().slice(0, 100))}, usage=${JSON.stringify(lastUsage)}`)

  const after = await fetchBalance(state)
  const balanceDelta = Math.round((after.balance - before.balance) * 100) / 100
  const trialDelta = before.trial && after.trial
    ? Math.round((after.trial.remainingCredits - before.trial.remainingCredits) * 100) / 100
    : null
  logInfo(`扣减对账: balance变化=${balanceDelta}${trialDelta !== null ? `, trial剩余变化=${trialDelta}` : ''}`)
}

async function runSingleCheckin(state) {
  const homeRes = await croliFetch(OPS_HOME_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${state.accessToken}` }
  })
  const { json: homeJson, text: homeText } = await readJsonSafe(homeRes)
  if (!homeRes.ok) {
    throw new Error(`GET ops/home HTTP ${homeRes.status}: ${redact(homeText).slice(0, 240)}`)
  }
  const root = homeJson?.data && typeof homeJson.data === 'object' ? homeJson.data : homeJson
  let task = null
  for (const program of root?.programs ?? []) {
    for (const item of program?.tasks ?? []) {
      if (item?.key === 'daily-checkin') {
        task = item
        break
      }
    }
    if (task) break
  }
  if (!task) return { outcome: 'inactive', credit: 0, message: '未找到 daily-checkin 任务' }
  const doneSet = new Set(['claimed', 'completed', 'complete', 'done', 'received'])
  const isDone = doneSet.has(String(task.status ?? '').toLowerCase()) ||
    (task.milestones ?? []).some((m) => doneSet.has(String(m?.status ?? '').toLowerCase()))
  if (isDone) {
    return { outcome: 'done', credit: 0, streak: task.streak?.current ?? 0, message: '今日已签到（幂等跳过）' }
  }

  const res = await croliFetch(OPS_CHECKIN_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${state.accessToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ taskId: task.id })
  })
  const { json, text } = await readJsonSafe(res)
  if (res.status === 409) {
    return { outcome: 'done', credit: 0, message: 'HTTP 409 已签到（幂等）' }
  }
  if (!res.ok) {
    throw new Error(`POST ops/checkin HTTP ${res.status}: ${redact(text).slice(0, 240)}`)
  }
  const data = json?.data && typeof json.data === 'object' ? json.data : json
  if (data?.alreadyCheckedIn === true) {
    return { outcome: 'done', credit: 0, streak: data?.streak?.current ?? 0, message: 'alreadyCheckedIn=true（幂等）' }
  }
  return {
    outcome: 'claimed',
    credit: Number(data?.creditsAwarded ?? 0),
    streak: data?.streak?.current ?? 0,
    message: `签到成功 +${Number(data?.creditsAwarded ?? 0)} 积分`
  }
}

async function runIdempotentCheckinTest(state) {
  const first = await runSingleCheckin(state)
  logInfo(`签到第 1 次: ${JSON.stringify(first)}`)
  const second = await runSingleCheckin(state)
  logInfo(`签到第 2 次: ${JSON.stringify(second)}`)
  if (second.outcome === 'claimed' && second.credit > 0) {
    throw new Error('签到幂等校验失败：第 2 次调用仍重复发放积分')
  }
  logInfo('✅ 签到幂等验证通过！')
}

function runSelftest() {
  logInfo('运行离线自检 (--selftest)...')

  // 1. Origin guard
  assert.equal(assertCroliOrigin('https://ds.croli.net/v1/models').hostname, 'ds.croli.net')
  assert.equal(assertCroliOrigin('https://api.croli.net/relay/api/device/challenge').hostname, 'api.croli.net')
  assert.equal(assertCroliOrigin('https://clerk.croli.net/oauth/token').hostname, 'clerk.croli.net')
  assert.throws(() => assertCroliOrigin('http://ds.croli.net/v1/models'), /Blocked outbound/)
  assert.throws(() => assertCroliOrigin('https://evil-croli.net/v1/models'), /Blocked outbound/)
  assert.throws(() => assertCroliOrigin('https://example.com/steal'), /Blocked outbound/)

  // 2. ECDSA P-256 device identity & signature verification
  const device = createDeviceIdentity()
  assert.match(device.deviceId, /^[0-9a-f]{64}$/)
  const pubKeyObj = crypto.createPublicKey(device.privateKeyPem)

  const reg = signDeviceRegisterChallenge({ device, challenge: 'chal_test_123' })
  assert.equal(reg.canonical, `croli-device-register\nchal_test_123\n${device.machineHash}`)
  assert.equal(
    crypto.verify('sha256', Buffer.from(reg.canonical, 'utf8'), { key: pubKeyObj, dsaEncoding: 'der' }, Buffer.from(reg.signature, 'base64url')),
    true
  )

  const signed = buildDeviceSignHeaders({
    device,
    apiKey: 'csk_test_example_key_123456',
    method: 'POST',
    url: 'https://ds.croli.net/v1/chat/completions?foo=bar',
    body: '{"model":"DeepSeek-V4.1-Flash"}',
    now: () => 1765350000123,
    nonce: () => '0123456789abcdef0123456789abcdef'
  })
  assert.deepEqual(Object.keys(signed.headers).sort(), [
    'x-croli-device-id',
    'x-croli-nonce',
    'x-croli-signature',
    'x-croli-timestamp'
  ])
  const lines = signed.canonical.split('\n')
  assert.equal(lines.length, 6)
  assert.equal(lines[0], 'POST')
  assert.equal(lines[1], '/v1/chat/completions')
  assert.equal(lines[2], '1765350000')
  assert.equal(lines[3], '0123456789abcdef0123456789abcdef')
  assert.equal(
    crypto.verify(
      'sha256',
      Buffer.from(signed.canonical, 'utf8'),
      { key: pubKeyObj, dsaEncoding: 'der' },
      Buffer.from(signed.headers['x-croli-signature'], 'base64url')
    ),
    true
  )

  // 3. Redaction
  const scrubbed = redact(`Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abcdef123456 csk_secretkey1234567890 ${device.privateKeyPem}`)
  assert.ok(!scrubbed.includes('eyJhbGci'))
  assert.ok(!scrubbed.includes('csk_secretkey1234567890'))
  assert.ok(!scrubbed.includes('BEGIN PRIVATE KEY'))

  // 4. Manual callback parser
  assert.deepEqual(parseCallbackInput('http://127.0.0.1:54321/callback?code=abc123&state=st1', 'st1'), { ok: true, code: 'abc123' })
  assert.equal(parseCallbackInput('http://127.0.0.1:54321/callback?code=abc123&state=wrong', 'st1').ok, false)

  logInfo('✅ 全部离线自检通过（同源守卫、ECDSA P-256 注册/请求双验签、脱敏、回调解析）。')
}

function parseCliArgs(argv) {
  const flags = { selftest: false, noOpen: false, manual: false, model: '' }
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--selftest') flags.selftest = true
    else if (arg === '--no-open') flags.noOpen = true
    else if (arg === '--manual') flags.manual = true
    else if (arg === '--model' && i + 1 < argv.length) {
      flags.model = String(argv[i + 1]).trim()
      i += 1
    } else if (arg.startsWith('--model=')) {
      flags.model = arg.slice('--model='.length).trim()
    } else if (!arg.startsWith('-')) {
      positional.push(arg)
    }
  }
  return { command: positional[0] || (flags.selftest ? 'selftest' : 'help'), flags }
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2))
  if (flags.selftest || command === 'selftest') {
    runSelftest()
    return
  }
  if (command === 'help') {
    console.log([
      'Stage 0 Croli Probe (standalone, zero dependencies)',
      'Commands:',
      '  node scripts/verify-croli.mjs --selftest             Offline crypto & origin-guard verification',
      '  node scripts/verify-croli.mjs all [--no-open]        Full Stage 0 gate (login -> register -> models -> chat -> checkin)',
      '  node scripts/verify-croli.mjs login [--no-open]      Clerk OAuth PKCE + device register + relay key + /v1/models',
      '  node scripts/verify-croli.mjs probe                  Re-check /v1/models and balance using saved probe state',
      '  node scripts/verify-croli.mjs chat [--model <id>]    Run 1 non-stream + 1 stream chat and diff balance',
      '  node scripts/verify-croli.mjs checkin                Verify idempotent daily check-in (runs twice)',
      '  node scripts/verify-croli.mjs reset                  Remove saved probe state file'
    ].join('\n'))
    return
  }
  if (command === 'reset') {
    const file = stateFilePath()
    rmSync(file, { force: true })
    logInfo(`已清理独立探测状态文件: ${file}`)
    return
  }

  let state = loadState() || { version: 1 }

  if (command === 'login' || (command === 'all' && !state.accessToken)) {
    const auth = await startOAuthLogin({ noOpen: flags.noOpen, manual: flags.manual })
    if (state.uid && auth.uid && state.uid !== auth.uid) {
      // Switching test account: generate a fresh device keypair to avoid device_account_limit
      delete state.device
      delete state.apiKey
    }
    state = { ...state, ...auth }
    saveState(state)
  }

  state = await ensureFreshJwt(state)
  state = await registerDevice(state)
  if (!state.apiKey || command === 'login' || command === 'all') {
    state = await fetchRelayKey(state)
  }

  if (command === 'login' || command === 'probe') {
    await probeModels(state)
    await fetchBalance(state)
    return
  }

  if (command === 'chat') {
    await runChatTests(state, flags.model)
    return
  }

  if (command === 'checkin') {
    await runIdempotentCheckinTest(state)
    return
  }

  if (command === 'all') {
    await runChatTests(state, flags.model)
    await runIdempotentCheckinTest(state)
    logInfo('🎉 阶段 0 全部本机门禁项执行完成！')
    return
  }

  throw new Error(`未知命令: ${command}`)
}

main().catch((err) => {
  logErr(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
