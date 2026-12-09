import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createLogger } from '#core/logger'
import {
  acquireInstanceLock,
  instanceLockPath,
  readInstanceLock,
  releaseInstanceLock,
  updateInstanceLock
} from '#core/runtime/instance-lock'
import { createFileLogSink, logFilePath } from '#core/runtime/log-sink'
import {
  AUTOSTART_REG_KEY,
  AUTOSTART_VALUE_NAME,
  buildAutostartCommand,
  getAutostartStatus,
  setAutostartEnabled
} from '#desktop/autostart'
import {
  buildAppWindowArgs,
  findAppBrowser,
  openDesktopAppWindow
} from '#desktop/browser-app'
import { launchDesktopRuntime, parseLauncherArgs } from '#desktop/launcher'
import {
  buildAppIconIco,
  installDesktopShortcuts,
  uninstallDesktopShortcuts
} from '../scripts/install-desktop.mjs'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

function withTempHome(fn) {
  const prev = process.env.WOOLGATHERING_HOME
  const dir = mkdtempSync(join(tmpdir(), 'wg-desktop-test-'))
  process.env.WOOLGATHERING_HOME = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.WOOLGATHERING_HOME
      else process.env.WOOLGATHERING_HOME = prev
      rmSync(dir, { recursive: true, force: true })
    })
}

test('runtime/instance-lock enforces atomic single-instance ownership and reclaims stale PIDs', async () => {
  await withTempHome(() => {
    // 1. Primary process acquires lock
    const first = acquireInstanceLock({ pid: 1001, host: '127.0.0.1', port: 3399, url: 'http://127.0.0.1:3399', checkAlive: () => true })
    assert.equal(first.acquired, true)
    assert.equal(existsSync(instanceLockPath()), true)

    // 2. Second process sees live owner and does NOT overwrite
    const second = acquireInstanceLock({ pid: 2002, host: '127.0.0.1', port: 3399, checkAlive: (p) => p === 1001 })
    assert.equal(second.acquired, false)
    assert.equal(second.existing.pid, 1001)

    // 3. Non-owner cannot update or release
    assert.equal(updateInstanceLock({ port: 4444 }, 2002), undefined)
    assert.equal(releaseInstanceLock(2002), false)
    assert.equal(readInstanceLock().port, 3399)

    // 4. Owner updates bound port cleanly
    const updated = updateInstanceLock({ port: 4321, url: 'http://127.0.0.1:4321' }, 1001)
    assert.equal(updated.port, 4321)

    // 5. Stale owner (dead PID) is reclaimed automatically by new launcher
    const reclaimed = acquireInstanceLock({ pid: 3003, host: '127.0.0.1', port: 3399, checkAlive: () => false })
    assert.equal(reclaimed.acquired, true)
    assert.equal(readInstanceLock().pid, 3003)

    // 6. Owner releases lock
    assert.equal(releaseInstanceLock(3003), true)
    assert.equal(existsSync(instanceLockPath()), false)
  })
})

test('runtime/log-sink redacts secrets defensively and rotates files above maxBytes', async () => {
  await withTempHome(() => {
    const sink = createFileLogSink({ maxBytes: 1024, mirrorConsole: false })
    const logger = createLogger({ prefix: '[desktop-test]', sink })

    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    logger.info(`Authorization: Bearer ${fakeJwt} key=sk-wg-1234567890abcdef1234567890`)

    // Write enough lines to trigger rotation
    for (let i = 0; i < 30; i += 1) {
      logger.info(`rotation padding line #${i} - ${'x'.repeat(60)}`)
    }

    const active = readFileSync(logFilePath(), 'utf8')
    const rotated = readFileSync(`${logFilePath()}.1`, 'utf8')
    const combined = active + rotated
    assert.equal(combined.includes(fakeJwt), false, 'JWT must never be written to log file')
    assert.equal(combined.includes('sk-wg-1234567890abcdef1234567890'), false, 'API key must never be written to log file')
    assert.ok(existsSync(`${logFilePath()}.1`), 'Expected rotated .log.1 backup file')
  })
})

test('desktop/browser-app discovers browsers via env and falls back cleanly', async () => {
  await withTempHome(() => {
    const fakeEnv = {
      'ProgramFiles(x86)': join('mock-pf86'),
      ProgramFiles: join('mock-pf'),
      LOCALAPPDATA: join('mock-local')
    }
    const edgePath = join('mock-pf86', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    const found = findAppBrowser({
      platform: 'win32',
      env: fakeEnv,
      existsSync: (p) => p === edgePath
    })
    assert.deepEqual(found, { name: 'Microsoft Edge', executable: edgePath })

    const args = buildAppWindowArgs('http://127.0.0.1:3399', { profileDir: join('mock-profile'), width: 1200, height: 800 })
    assert.ok(args.includes('--app=http://127.0.0.1:3399'))
    assert.ok(args.includes(`--user-data-dir=${join('mock-profile')}`))
    assert.ok(args.includes('--window-size=1200,800'))
    assert.ok(args.includes('--disable-extensions'))
    assert.ok(args.includes('--disable-sync'))

    const spawns = []
    const mockSpawn = (cmd, spawnArgs) => {
      spawns.push({ cmd, spawnArgs })
      return { on() {}, unref() {} }
    }

    const appRes = openDesktopAppWindow('http://127.0.0.1:3399', {
      platform: 'win32',
      env: fakeEnv,
      existsSync: (p) => p === edgePath,
      spawn: mockSpawn
    })
    assert.equal(appRes.mode, 'app-window')
    assert.equal(spawns[0].cmd, edgePath)

    const fallbackRes = openDesktopAppWindow('http://127.0.0.1:3399', {
      platform: 'win32',
      env: fakeEnv,
      existsSync: () => false,
      spawn: mockSpawn
    })
    assert.equal(fallbackRes.mode, 'default-browser')
    assert.equal(spawns[1].cmd, 'cmd')
  })
})

test('desktop/autostart queries, enables, and disables Windows HKCU Run cleanly via reg.exe', () => {
  assert.equal(getAutostartStatus({ platform: 'linux' }).supported, false)
  assert.equal(setAutostartEnabled(true, { platform: 'linux' }).supported, false)

  const calls = []
  let regValue = ''
  const mockExec = (bin, args) => {
    calls.push({ bin, args })
    if (args[0] === 'query') {
      if (!regValue) throw new Error('ERROR: The system was unable to find the specified registry key or value.')
      return `\n${AUTOSTART_REG_KEY}\n    ${AUTOSTART_VALUE_NAME}    REG_SZ    ${regValue}\n`
    }
    if (args[0] === 'add') {
      const dIdx = args.indexOf('/d')
      regValue = args[dIdx + 1]
      return 'The operation completed successfully.'
    }
    if (args[0] === 'delete') {
      regValue = ''
      return 'The operation completed successfully.'
    }
    return ''
  }

  assert.equal(getAutostartStatus({ platform: 'win32', execFileSync: mockExec }).enabled, false)

  const expectedCmd = buildAutostartCommand({ vbsPath: 'mock-woolgathering.vbs' })
  assert.equal(expectedCmd, 'wscript.exe //nologo "mock-woolgathering.vbs" -Silent')

  const enabled = setAutostartEnabled(true, { platform: 'win32', vbsPath: 'mock-woolgathering.vbs', execFileSync: mockExec })
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.command, expectedCmd)

  const queried = getAutostartStatus({ platform: 'win32', execFileSync: mockExec })
  assert.equal(queried.enabled, true)
  assert.equal(queried.command, expectedCmd)

  const disabled = setAutostartEnabled(false, { platform: 'win32', execFileSync: mockExec })
  assert.equal(disabled.enabled, false)
  assert.equal(getAutostartStatus({ platform: 'win32', execFileSync: mockExec }).enabled, false)
  assert.ok(calls.every((c) => c.bin === 'reg.exe'))
})

test('desktop/launcher boots single-port runtime, logs redacted output, deduplicates second launch, and shuts down cleanly on tray stdin EOF', async () => {
  await withTempHome(async () => {
    assert.deepEqual(parseLauncherArgs(['--no-window', '--tray-managed', '--port', '4123']), {
      openWindow: false,
      trayManaged: true,
      logFile: true,
      bindHost: undefined,
      port: 4123
    })

    const openedUrls = []
    const runtime = await launchDesktopRuntime({
      port: 0,
      autoCheckin: false,
      startTimers: false,
      waitInitialRefresh: false,
      openWindow: true,
      openWindowFn: (u) => {
        openedUrls.push(u)
        return { ok: true, mode: 'app-window', browser: 'MockEdge' }
      }
    })

    try {
      assert.equal(runtime.alreadyRunning, false)
      assert.equal(openedUrls.length, 1)
      assert.equal(openedUrls[0], runtime.url)

      const lock = readInstanceLock()
      assert.equal(lock.pid, process.pid)
      assert.equal(lock.url, runtime.url)

      const healthRes = await fetch(`${runtime.url}/health`)
      assert.equal(healthRes.status, 200)

      // Log file exists and never leaks adminToken
      const logContent = readFileSync(logFilePath(), 'utf8')
      assert.ok(logContent.includes(runtime.url))
      assert.equal(logContent.includes(runtime.app.adminToken), false, 'adminToken must never appear in log file')
    } finally {
      await runtime.stop()
    }
    assert.equal(existsSync(instanceLockPath()), false, 'Lock must be released on stop()')

    // Subprocess --tray-managed graceful shutdown on stdin EOF
    const child = spawn(
      process.execPath,
      [join(ROOT_DIR, 'src', 'desktop', 'launcher.js'), '--no-window', '--tray-managed', '--port', '0'],
      {
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )

    const deadline = Date.now() + 8000
    let childLock
    while (Date.now() < deadline) {
      childLock = readInstanceLock()
      if (childLock?.url) break
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.ok(childLock?.url, 'Tray-managed child should write instance.json with bound URL')

    const childHealth = await fetch(`${childLock.url}/health`)
    assert.equal(childHealth.status, 200)

    // Second launch while child is running detects existing instance and does NOT start a duplicate server
    const dupUrls = []
    const second = await launchDesktopRuntime({
      port: 0,
      openWindow: true,
      openWindowFn: (u) => {
        dupUrls.push(u)
        return { ok: true, mode: 'app-window', browser: 'MockEdge' }
      }
    })
    assert.equal(second.alreadyRunning, true)
    assert.equal(second.existing.pid, child.pid)
    assert.deepEqual(dupUrls, [childLock.url])

    // Closing stdin pipe triggers graceful shutdown & lock cleanup
    const exitCodePromise = new Promise((resolve) => child.once('exit', resolve))
    child.stdin.end()
    const exitCode = await exitCodePromise
    assert.equal(exitCode, 0)
    assert.equal(existsSync(instanceLockPath()), false, 'Child must remove instance.json on graceful EOF shutdown')
  })
})

test('scripts/install-desktop generates valid ICO binary and installs/uninstalls Windows shortcuts in isolated temp dirs', async () => {
  await withTempHome((tempHome) => {
    const ico = buildAppIconIco()
    assert.equal(ico.readUInt16LE(0), 0)
    assert.equal(ico.readUInt16LE(2), 1)
    assert.equal(ico.readUInt16LE(4), 1)
    assert.equal(ico.readUInt8(6), 32)
    assert.equal(ico.readUInt8(7), 32)
    assert.ok(ico.length > 4000)

    if (process.platform === 'win32') {
      const tempDesktop = join(tempHome, 'MockDesktop')
      const tempStartMenu = join(tempHome, 'MockStartMenu')
      const installed = installDesktopShortcuts({
        dirs: { desktopDir: tempDesktop, startMenuDir: tempStartMenu }
      })
      assert.equal(installed.supported, true)
      assert.equal(installed.installed.length, 2)
      assert.equal(existsSync(join(tempDesktop, 'woolgathering.lnk')), true)
      assert.equal(existsSync(join(tempStartMenu, 'woolgathering.lnk')), true)
      assert.equal(existsSync(installed.iconPath), true)

      const uninstalled = uninstallDesktopShortcuts({
        dirs: { desktopDir: tempDesktop, startMenuDir: tempStartMenu },
        execFileSync: () => '' // Do not touch real HKCU registry in unit tests
      })
      assert.equal(uninstalled.removed.length, 2)
      assert.equal(existsSync(join(tempDesktop, 'woolgathering.lnk')), false)
      assert.equal(existsSync(join(tempStartMenu, 'woolgathering.lnk')), false)
    }
  })
})
