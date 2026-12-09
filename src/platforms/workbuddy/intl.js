/**
 * International WorkBuddy deployment (`workbuddy-intl`).
 *
 * Independent of `workbuddy-cn`: single-host `https://www.workbuddy.ai` route,
 * `loginPlatform: 'workbuddy-ai'`, no daily check-in (`checkin: false`), no
 * free empty-message probe (`freeProbe: false`), and no `/v2/chat/busy`
 * endpoint (`hasBusy: false`).
 */

import { assertPlatformContract } from '#platforms/contract'

import { createWorkBuddyPlatform } from './shared/platform.js'

export const WORKBUDDY_INTL_CONFIG = Object.freeze({
  id: 'workbuddy-intl',
  displayName: 'WorkBuddy 国际版',
  creditUnit: 'credits',
  endpoint: 'https://www.workbuddy.ai',
  apiDomain: 'www.workbuddy.ai',
  loginPlatform: 'workbuddy-ai',
  platform: 'workbuddy-ai',
  productCode: 'workbuddy',
  ideName: 'WorkBuddy',
  ideVersion: '5.5.2',
  version: '5.5.2',
  userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
  freeProbe: false,
  hasBusy: false,
  autoProbeIntervalMs: 24 * 3600_000,
  capabilities: Object.freeze({
    login: true,
    checkin: false,
    freeProbe: false,
    hasBusy: false,
    streaming: true,
    nonStreaming: true,
    tools: true,
    vision: true,
    reasoning: true
  })
})

export function createWorkBuddyIntlPlatform() {
  return assertPlatformContract(createWorkBuddyPlatform(WORKBUDDY_INTL_CONFIG))
}

export const workbuddyIntl = createWorkBuddyIntlPlatform()
