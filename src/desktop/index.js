/**
 * Public exports for `#desktop/*`.
 */

export {
  appProfileDir,
  buildAppWindowArgs,
  defaultBrowserCandidates,
  findAppBrowser,
  openDesktopAppWindow
} from './browser-app.js'
export {
  AUTOSTART_REG_KEY,
  AUTOSTART_VALUE_NAME,
  buildAutostartCommand,
  defaultVbsLauncherPath,
  getAutostartStatus,
  resolveWindowsShortcutDirs,
  setAutostartEnabled
} from './autostart.js'
export { launchDesktopRuntime, parseLauncherArgs } from './launcher.js'
