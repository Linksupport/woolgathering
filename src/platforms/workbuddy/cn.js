/**
 * Domestic WorkBuddy deployment (`workbuddy-cn`).
 *
 * Independent of `workbuddy-intl`: uses `www.workbuddy.cn` for auth, catalog,
 * billing, and daily check-in, and `copilot.tencent.com` as primary chat route
 * with `www.workbuddy.cn` as fallback.
 */

import { assertPlatformContract } from '#platforms/contract'

import { createWorkBuddyPlatform } from './shared/platform.js'

export const WORKBUDDY_CN_CONFIG = Object.freeze({
  id: 'workbuddy-cn',
  displayName: 'WorkBuddy 国内版',
  creditUnit: 'credits',
  endpoint: 'https://www.workbuddy.cn',
  apiDomain: 'www.workbuddy.cn',
  chatEndpoint: 'https://copilot.tencent.com',
  chatApiDomain: 'copilot.tencent.com',
  loginPlatform: 'workbuddy',
  platform: 'workbuddy',
  productCode: 'workbuddy',
  ideName: 'WorkBuddy',
  ideVersion: '5.5.2',
  version: '5.5.2',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
  freeProbe: true,
  hasBusy: true,
  autoProbeIntervalMs: 10 * 60_000,
  capabilities: Object.freeze({
    login: true,
    checkin: true,
    freeProbe: true,
    hasBusy: true,
    streaming: true,
    nonStreaming: true,
    tools: true,
    vision: true,
    reasoning: true
  })
})

export function createWorkBuddyCnPlatform() {
  return assertPlatformContract(createWorkBuddyPlatform(WORKBUDDY_CN_CONFIG))
}

export const workbuddyCn = createWorkBuddyCnPlatform()
