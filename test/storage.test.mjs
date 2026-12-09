import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'

import {
  currentWindowsSid,
  ensureHomeDir,
  ensureStorageDir,
  platformDataDir,
  readJsonFile,
  restrictToCurrentUser,
  storageFilePath,
  woolgatheringHome,
  writeJsonAtomic
} from '#core/storage/paths'
import {
  accountsFilePath,
  addAccount,
  getAccount,
  listAccounts,
  readAccountsState,
  removeAccount,
  updateAccount
} from '#core/storage/accounts'
import {
  credentialsFilePath,
  deleteCredential,
  getCredentialSummary,
  hasCredential,
  listCredentialSummaries,
  readCredentialSecret,
  setCredential,
  updateCredential
} from '#core/storage/credentials'
import {
  createApiKey,
  DEFAULT_SETTINGS,
  getDefaultSettings,
  hashApiKey,
  readSettings,
  revokeApiKey,
  setApiKeyEnabled,
  settingsFilePath,
  updateSettings,
  verifyApiKey
} from '#core/storage/settings'

async function withTempHome(fn, { trailingSep = false } = {}) {
  const prevHome = process.env.WOOLGATHERING_HOME
  const tempRoot = mkdtempSync(join(tmpdir(), 'wg-storage-test-'))
  const homePath = join(tempRoot, 'home')
  process.env.WOOLGATHERING_HOME = trailingSep ? `${homePath}${sep}` : homePath
  try {
    return await fn({ tempRoot, homePath })
  } finally {
    if (prevHome === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prevHome
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function getWhoamiIdentity() {
  const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true
  }).trim()
  const match = /^"([^"]+)","(S-1-\d+(?:-\d+)+)"$/.exec(out)
  assert.ok(match, `Unexpected whoami /user output: ${out}`)
  return { principal: match[1], sid: match[2] }
}

function assertRestrictedAcl(targetPath, { isDirectory }) {
  if (process.platform === 'win32') {
    const { principal, sid } = getWhoamiIdentity()
    assert.equal(currentWindowsSid(), sid)

    const sddl = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:WG_ACL_TARGET).Sddl'],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, WG_ACL_TARGET: targetPath }
      }
    ).trim()
    assert.ok(sddl.includes(sid), `Expected SDDL to contain current user SID ${sid}, got: ${sddl}`)
    assert.ok(/D:P[A-Z]*\(/.test(sddl), `Expected protected DACL (D:P...) in SDDL, got: ${sddl}`)
    assert.equal(/\([^;]*;[^;]*ID[^;]*;/.test(sddl), false, `Expected zero inherited (ID) ACEs in SDDL, got: ${sddl}`)

    const icaclsOut = execFileSync('icacls', [targetPath], {
      encoding: 'utf8',
      windowsHide: true
    })
    assert.ok(
      icaclsOut.toLowerCase().includes(principal.toLowerCase()),
      `Expected icacls output to contain ${principal}, got:\n${icaclsOut}`
    )
    const expectedPerm = isDirectory ? '(OI)(CI)(F)' : '(F)'
    assert.ok(
      icaclsOut.includes(expectedPerm),
      `Expected icacls output to contain ${expectedPerm}, got:\n${icaclsOut}`
    )
    assert.equal(
      icaclsOut.includes('(I)'),
      false,
      `Expected zero inherited (I) ACEs in icacls output, got:\n${icaclsOut}`
    )
  } else {
    const mode = statSync(targetPath).mode & 0o777
    assert.equal(mode, isDirectory ? 0o700 : 0o600)
  }
}

test('storage/paths resolves WOOLGATHERING_HOME dynamically, rejects traversal, and writes atomically with restricted ACLs', async () => {
  await withTempHome(({ homePath }) => {
    assert.equal(woolgatheringHome(), resolve(homePath))
    assert.equal(storageFilePath('a', 'b.json'), join(resolve(homePath), 'a', 'b.json'))
    assert.throws(() => storageFilePath('..', 'escape.json'))
    assert.throws(() => storageFilePath('a/b', 'file.json'))
    assert.throws(() => storageFilePath('a\\b', 'file.json'))
    assert.throws(() => ensureStorageDir(''))
    assert.throws(() => ensureStorageDir('..'))

    const ensuredHome = ensureHomeDir({ restrictAccess: true })
    assert.equal(ensuredHome, resolve(homePath))
    assertRestrictedAcl(ensuredHome, { isDirectory: true })

    const pDataDir = platformDataDir('workbuddy')
    assert.equal(pDataDir, join(resolve(homePath), 'platforms', 'workbuddy'))
    assert.ok(existsSync(pDataDir))

    const missing = readJsonFile(join(homePath, 'missing.json'), { ok: false })
    assert.deepEqual(missing, { ok: false })
    const badJsonPath = join(homePath, 'bad.json')
    writeFileSync(badJsonPath, '{broken json', 'utf8')
    assert.deepEqual(readJsonFile(badJsonPath, { fallback: true }), { fallback: true })

    const target = join(homePath, 'restricted', 'secret.json')
    const backup = join(homePath, 'restricted', 'secret.prev.json')
    writeJsonAtomic(target, { step: 1 }, { restrictAccess: true, restrictDir: true, pretty: true })
    assert.deepEqual(readJsonFile(target), { step: 1 })
    assertRestrictedAcl(join(homePath, 'restricted'), { isDirectory: true })
    assertRestrictedAcl(target, { isDirectory: false })

    writeJsonAtomic(target, { step: 2 }, { restrictAccess: true, backupPath: backup })
    assert.deepEqual(readJsonFile(target), { step: 2 })
    assert.deepEqual(readJsonFile(backup), { step: 1 })

    const leftover = readdirSync(join(homePath, 'restricted')).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftover, [])

    const dirAsTarget = join(homePath, 'cannot-overwrite-dir')
    mkdirSync(dirAsTarget, { recursive: true })
    writeFileSync(join(dirAsTarget, 'keep.txt'), 'keep', 'utf8')
    assert.throws(() => writeJsonAtomic(dirAsTarget, { fail: true }))
    const parentTemps = readdirSync(homePath).filter((name) => name.includes('.tmp'))
    assert.deepEqual(parentTemps, [])
  }, { trailingSep: true })

  const prev = process.env.WOOLGATHERING_HOME
  try {
    process.env.WOOLGATHERING_HOME = '   '
    assert.equal(woolgatheringHome(), join(homedir(), '.woolgathering'))
    delete process.env.WOOLGATHERING_HOME
    assert.equal(woolgatheringHome(), join(homedir(), '.woolgathering'))
  } finally {
    if (prev === undefined) delete process.env.WOOLGATHERING_HOME
    else process.env.WOOLGATHERING_HOME = prev
  }

  await withTempHome(({ homePath }) => {
    const manualFile = join(homePath, 'manual.txt')
    mkdirSync(homePath, { recursive: true })
    writeFileSync(manualFile, 'hi', 'utf8')
    const res = restrictToCurrentUser(manualFile, { isDirectory: false })
    assert.equal(res.ok, true)
    assertRestrictedAcl(manualFile, { isDirectory: false })
  })
})

test('storage/accounts manages monotonic non-reused sequences, collision advance, clamping, and recursive secret rejection', async () => {
  await withTempHome(() => {
    assert.deepEqual(readAccountsState(), { version: 1, nextSeq: 1, accounts: [] })

    const a1 = addAccount({ platform: 'workbuddy-cn', label: 'Mainland #1', meta: { tier: 'pro' } })
    assert.equal(a1.id, 'workbuddy-cn-1')
    assert.equal(a1.seq, 1)
    assert.equal(a1.platform, 'workbuddy-cn')
    assert.equal(a1.enabled, true)

    const a2 = addAccount({ id: 'workbuddy-cn-3', platform: 'workbuddy-cn', label: 'Explicit #3' })
    assert.equal(a2.id, 'workbuddy-cn-3')
    assert.equal(a2.seq, 2)

    const a3 = addAccount({ platform: 'workbuddy-cn', label: 'Auto skips colliding id' })
    assert.equal(a3.seq, 4)
    assert.equal(a3.id, 'workbuddy-cn-4')

    const a4 = addAccount({ platform: 'workbuddy-intl', label: 'Intl #1', enabled: false })
    assert.equal(a4.seq, 5)
    assert.equal(a4.id, 'workbuddy-intl-5')

    assert.equal(listAccounts().length, 4)
    assert.equal(listAccounts({ platform: 'workbuddy-cn' }).length, 3)
    assert.equal(listAccounts({ enabled: false }).length, 1)
    assert.equal(getAccount('workbuddy-intl-5')?.label, 'Intl #1')

    assert.throws(() => addAccount({ platform: '' }))
    assert.throws(() => addAccount({ id: 'workbuddy-cn-1', platform: 'workbuddy-cn' }))

    const updated = updateAccount('workbuddy-cn-1', {
      label: 'Updated #1',
      uid: 'u-100',
      nickname: 'Link',
      accountType: 'pro',
      enabled: false,
      meta: { note: 'ok' },
      lastLoginAt: 1765000001000,
      lastCheckinDay: '2026-12-07'
    })
    assert.equal(updated.label, 'Updated #1')
    assert.equal(updated.uid, 'u-100')
    assert.equal(updated.enabled, false)
    assert.equal(updated.lastCheckinDay, '2026-12-07')
    assert.equal(updateAccount('missing-id', { label: 'x' }), undefined)

    try {
      const attempted = updateAccount('workbuddy-cn-1', { id: 'forged-id', seq: 999, label: 'KeepIdentity' })
      if (attempted) {
        assert.equal(attempted.id, 'workbuddy-cn-1')
        assert.equal(attempted.seq, 1)
      }
    } catch (err) {
      assert.ok(err instanceof Error)
    }
    const persistedAfterAttempt = getAccount('workbuddy-cn-1')
    assert.equal(persistedAfterAttempt.id, 'workbuddy-cn-1')
    assert.equal(persistedAfterAttempt.seq, 1)

    for (const acc of listAccounts()) {
      const res = removeAccount(acc.id)
      assert.equal(res.removed, true)
    }
    assert.equal(removeAccount('nonexistent').removed, false)
    assert.deepEqual(listAccounts(), [])
    assert.equal(readAccountsState().nextSeq, 6)

    const a5 = addAccount({ platform: 'workbuddy-cn', label: 'After wipe' })
    assert.equal(a5.seq, 6)
    assert.equal(a5.id, 'workbuddy-cn-6')

    writeJsonAtomic(accountsFilePath(), {
      version: 1,
      nextSeq: 2,
      accounts: [a5]
    })
    const clamped = readAccountsState()
    assert.equal(clamped.nextSeq, 7)

    const secretPayloads = [
      { platform: 'workbuddy-cn', accessToken: 'tok' },
      { platform: 'workbuddy-cn', RefreshToken: 'ref' },
      { platform: 'workbuddy-cn', meta: { token: 't' } },
      { platform: 'workbuddy-cn', meta: { nested: { apiKey: 'k' } } },
      { platform: 'workbuddy-cn', meta: { headers: [{ Authorization: 'Bearer x' }] } },
      { platform: 'workbuddy-cn', meta: { extra: [{ 'X-Refresh-Token': 'x' }] } },
      { platform: 'workbuddy-cn', meta: { password: 'p', secret: 's' } }
    ]
    for (const bad of secretPayloads) {
      assert.throws(() => addAccount(bad))
    }
    assert.throws(() => updateAccount('workbuddy-cn-6', { meta: { nested: { AccessToken: 'leak' } } }))
    assert.equal(listAccounts().length, 1)
  })
})

test('storage/credentials isolates tokens from summaries, enforces validation, and locks ACLs', async () => {
  await withTempHome(({ homePath }) => {
    assert.equal(hasCredential('acc-1'), false)
    assert.equal(getCredentialSummary('acc-1'), undefined)
    assert.deepEqual(listCredentialSummaries(), [])
    assert.equal(readCredentialSecret('acc-1'), undefined)
    assert.equal(updateCredential('acc-1', { accessToken: 'tok-new' }), undefined)

    assert.throws(() => setCredential('', { accessToken: 'tok' }))
    assert.throws(() => setCredential('acc-1', { accessToken: '' }))
    assert.throws(() => setCredential('acc-1', { accessToken: 123 }))
    assert.throws(() => setCredential('acc-1', { accessToken: 'tok', expiresAt: -1 }))
    assert.throws(() => setCredential('acc-1', { accessToken: 'tok', refreshExpiresAt: Number.NaN }))
    assert.throws(() => setCredential('acc-1', { accessToken: 'tok', domain: 42 }))

    const summary = setCredential('acc-1', {
      accessToken: 'secret-access-token-1',
      refreshToken: 'secret-refresh-token-1',
      expiresAt: 1800000000000,
      refreshExpiresAt: 1805000000000,
      domain: 'www.workbuddy.cn'
    })
    assert.equal(summary.accountId, 'acc-1')
    assert.equal(summary.hasAccessToken, true)
    assert.equal(summary.hasRefreshToken, true)
    assert.equal(summary.domain, 'www.workbuddy.cn')
    assert.equal('accessToken' in summary, false)
    assert.equal('refreshToken' in summary, false)
    assert.equal(JSON.stringify(summary).includes('secret-access-token-1'), false)
    assert.equal(JSON.stringify(summary).includes('secret-refresh-token-1'), false)

    assert.equal(hasCredential('acc-1'), true)
    const listed = listCredentialSummaries()
    assert.equal(listed.length, 1)
    assert.equal(JSON.stringify(listed).includes('secret-access-token-1'), false)
    assert.equal(JSON.stringify(listed).includes('secret-refresh-token-1'), false)

    const secret = readCredentialSecret('acc-1')
    assert.equal(secret.accessToken, 'secret-access-token-1')
    assert.equal(secret.refreshToken, 'secret-refresh-token-1')
    assert.equal(secret.domain, 'www.workbuddy.cn')

    assertRestrictedAcl(resolve(homePath), { isDirectory: true })
    assertRestrictedAcl(credentialsFilePath(), { isDirectory: false })

    assert.throws(() => updateCredential('acc-1', null))
    assert.throws(() => updateCredential('acc-1', { accessToken: '' }))
    assert.throws(() => updateCredential('acc-1', { accessToken: 123 }))
    assert.throws(() => updateCredential('acc-1', { expiresAt: -5 }))

    const updatedSummary = updateCredential('acc-1', {
      accessToken: 'secret-access-token-2',
      expiresAt: 1801000000000
    })
    assert.equal(updatedSummary.hasAccessToken, true)
    assert.equal(updatedSummary.hasRefreshToken, true)
    assert.equal(updatedSummary.expiresAt, 1801000000000)
    assert.equal('accessToken' in updatedSummary, false)
    assert.equal('refreshToken' in updatedSummary, false)
    assert.equal(readCredentialSecret('acc-1').accessToken, 'secret-access-token-2')
    assert.equal(readCredentialSecret('acc-1').refreshToken, 'secret-refresh-token-1')
    assertRestrictedAcl(credentialsFilePath(), { isDirectory: false })

    assert.deepEqual(deleteCredential('missing'), { deleted: false })
    assert.deepEqual(deleteCredential('acc-1'), { deleted: true })
    assert.equal(hasCredential('acc-1'), false)
    assert.equal(readCredentialSecret('acc-1'), undefined)
    assertRestrictedAcl(credentialsFilePath(), { isDirectory: false })
  })
})

test('storage/settings validates strict updates, normalizes corrupt files, and hashes API keys', async () => {
  await withTempHome(() => {
    assert.equal(DEFAULT_SETTINGS.server.bindHost, '127.0.0.1')
    assert.equal(DEFAULT_SETTINGS.server.port, 3399)
    assert.equal(DEFAULT_SETTINGS.failover.autoSwitch, true)
    assert.equal(DEFAULT_SETTINGS.refresh.balanceIntervalMs, 60_000)
    assert.equal(DEFAULT_SETTINGS.refresh.tokenKeepaliveIntervalMs, 600_000)
    assert.deepEqual(getDefaultSettings(), DEFAULT_SETTINGS)

    const initial = readSettings()
    assert.deepEqual(initial, DEFAULT_SETTINGS)

    const updated = updateSettings({
      server: { bindHost: '127.0.0.1', port: 4455 },
      failover: { autoSwitch: false },
      refresh: { balanceIntervalMs: 30_000, tokenKeepaliveIntervalMs: 120_000 }
    })
    assert.equal(updated.server.port, 4455)
    assert.equal(updated.failover.autoSwitch, false)
    assert.equal(updated.refresh.balanceIntervalMs, 30_000)
    assert.equal(updated.refresh.tokenKeepaliveIntervalMs, 120_000)

    const invalidPatches = [
      { server: { port: 0 } },
      { server: { port: 65536 } },
      { server: { port: 3399.5 } },
      { server: { bindHost: '   ' } },
      { failover: { autoSwitch: 'true' } },
      { refresh: { balanceIntervalMs: 999 } },
      { refresh: { tokenKeepaliveIntervalMs: 500 } },
      { apiKeys: 'not-an-array' }
    ]
    for (const badPatch of invalidPatches) {
      assert.throws(
        () => updateSettings(badPatch),
        (err) => err instanceof TypeError || err instanceof RangeError
      )
    }
    assert.equal(readSettings().server.port, 4455)

    assert.throws(() => createApiKey(''))
    assert.throws(() => createApiKey('   '))
    assert.throws(() => createApiKey(null))

    const { keyRecord, plaintextKey } = createApiKey('  Local CLI  ', { rateLimitRpm: 60 })
    assert.equal(keyRecord.name, 'Local CLI')
    assert.equal(keyRecord.enabled, true)
    assert.match(plaintextKey, /^sk-wg-[0-9a-f]+$/i)
    assert.equal(keyRecord.keyHash, hashApiKey(plaintextKey))
    assert.equal('plaintextKey' in keyRecord, false)

    const rawSettingsText = readFileSync(settingsFilePath(), 'utf8')
    assert.equal(rawSettingsText.includes(plaintextKey), false)
    assert.equal(JSON.stringify(readSettings()).includes(plaintextKey), false)

    const verified = verifyApiKey(plaintextKey)
    assert.equal(verified?.id, keyRecord.id)
    assert.equal(verifyApiKey('sk-wg-wrong-key'), undefined)
    assert.equal(verifyApiKey(''), undefined)
    assert.equal(verifyApiKey(null), undefined)

    setApiKeyEnabled(keyRecord.id, false)
    assert.equal(verifyApiKey(plaintextKey), undefined)
    setApiKeyEnabled(keyRecord.id, true)
    assert.equal(verifyApiKey(plaintextKey)?.id, keyRecord.id)

    revokeApiKey(keyRecord.id)
    assert.equal(verifyApiKey(plaintextKey), undefined)

    writeJsonAtomic(settingsFilePath(), {
      version: 1,
      server: { bindHost: '', port: 99999 },
      failover: { autoSwitch: 'nope' },
      refresh: { balanceIntervalMs: 10, tokenKeepaliveIntervalMs: -5 }
    })
    const normalized = readSettings()
    assert.equal(normalized.server.bindHost, '127.0.0.1')
    assert.equal(normalized.server.port, 3399)
    assert.equal(normalized.failover.autoSwitch, true)
    assert.equal(normalized.refresh.balanceIntervalMs, 60_000)
    assert.equal(normalized.refresh.tokenKeepaliveIntervalMs, 600_000)
  })
})

test('storage/credentials preserves prototype-named accountId across atomic write and read', async () => {
  await withTempHome(() => {
    const summary = setCredential('__proto__', { accessToken: 'proto-access-token-123' })
    assert.equal(summary.accountId, '__proto__')
    assert.equal(summary.hasAccessToken, true)
    assert.equal(hasCredential('__proto__'), true)
    assert.equal(readCredentialSecret('__proto__')?.accessToken, 'proto-access-token-123')
  })
})
