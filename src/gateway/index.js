/**
 * Barrel exports for `#gateway/*`.
 */

export {
  authenticateGatewayRequest,
  createKeyRateLimiter,
  extractBearerKey
} from './auth.js'

export {
  SSE_DONE_FRAME,
  createCompletionMeta,
  formatNonStreamCompletion,
  formatOpenAiUsage,
  formatSseChunk,
  mapClassifiedErrorToOpenAi,
  mapFinishReason,
  openAiError,
  validateChatRequest
} from './openai-wire.js'

export {
  DEFAULT_RETRY_DELAYS_MS,
  executeChatStream,
  listMergedModels
} from './router.js'

export { createGatewayServer } from './server.js'
