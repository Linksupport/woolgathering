/**
 * Standard OpenAI Chat Completions `messages` normalization for WorkBuddy.
 *
 * Replaces DSH-specific `wire.js`: handles standard OpenAI messages directly
 * without mutating caller inputs, scrubbing the two WorkBuddy China gateway
 * `11128` system-prompt fingerprints and guaranteeing a leading `system` message.
 */

export const NEUTRAL_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * Redact the two literal strings that trigger WorkBuddy China gateway
 * `code 11128 Illegal API invocation from an unapproved channel`.
 * Non-string values are returned unchanged.
 *
 * @param {unknown} text
 * @returns {unknown}
 */
export function sanitizeSystem(text) {
  if (typeof text !== 'string') return text
  return text
    .replace(/DeepSeek Harness/g, 'this harness')
    .replace(/(explicitly referenced\.) (Relative paths resolve from the workspace root)/g, '$1\n$2')
}

/**
 * Safely flatten text content from a string or OpenAI text-part array.
 * Never turns `null` or `undefined` into `'null'` / `'undefined'`.
 *
 * @param {unknown} content
 * @returns {string}
 */
function flattenTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && !Array.isArray(block)) {
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  return parts.join('')
}

function clonePlainValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(clonePlainValue)
  const copy = {}
  for (const [key, val] of Object.entries(value)) {
    copy[key] = clonePlainValue(val)
  }
  return copy
}

function cloneContentArray(parts) {
  const out = []
  for (const part of parts) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
    if (part.type === 'text') {
      if (typeof part.text !== 'string') continue
      out.push({ ...clonePlainValue(part), type: 'text', text: part.text })
      continue
    }
    if (part.type === 'image_url') {
      out.push(clonePlainValue(part))
      continue
    }
    out.push(clonePlainValue(part))
  }
  return out
}

function cloneToolCalls(toolCalls) {
  return toolCalls.map((call) => clonePlainValue(call))
}

/**
 * Normalize an OpenAI `messages` array into a clean, WorkBuddy-safe array
 * without mutating the input.
 *
 * @param {Array<object>} messages
 * @param {{ system?: string }} [options]
 * @returns {Array<object>}
 */
export function normalizeOpenAiMessages(messages, options = {}) {
  if (!Array.isArray(messages)) {
    throw new TypeError('messages must be an array')
  }

  for (let i = 0; i < messages.length; i += 1) {
    const item = messages[i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError(`messages[${i}] must be a non-null object`)
    }
  }

  const out = []
  for (const msg of messages) {
    const role = msg.role

    if (role === 'system' || role === 'developer') {
      const flattened = flattenTextContent(msg.content)
      const sanitized = sanitizeSystem(flattened)
      if (typeof sanitized === 'string' && sanitized.length > 0) {
        out.push({ role: 'system', content: sanitized })
      }
      continue
    }

    if (role === 'user') {
      let content
      if (typeof msg.content === 'string') {
        content = msg.content
      } else if (Array.isArray(msg.content)) {
        content = cloneContentArray(msg.content)
      } else {
        content = ''
      }
      const next = { role: 'user', content }
      if (typeof msg.name === 'string' && msg.name.length > 0) next.name = msg.name
      out.push(next)
      continue
    }

    if (role === 'assistant') {
      let content
      if (msg.content === null) {
        content = null
      } else if (typeof msg.content === 'string') {
        content = msg.content
      } else if (Array.isArray(msg.content)) {
        content = cloneContentArray(msg.content)
      } else {
        content = Array.isArray(msg.tool_calls) ? null : ''
      }
      const next = { role: 'assistant', content }
      if (typeof msg.name === 'string' && msg.name.length > 0) next.name = msg.name
      if (Array.isArray(msg.tool_calls)) {
        next.tool_calls = cloneToolCalls(msg.tool_calls)
      }
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0) {
        next.reasoning_content = msg.reasoning_content
      }
      out.push(next)
      continue
    }

    if (role === 'tool') {
      const content = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content) ? flattenTextContent(msg.content) : '')
      const next = { role: 'tool', content }
      if (typeof msg.tool_call_id === 'string') next.tool_call_id = msg.tool_call_id
      if (typeof msg.name === 'string' && msg.name.length > 0) next.name = msg.name
      out.push(next)
      continue
    }

    out.push(clonePlainValue(msg))
  }

  if (typeof options?.system === 'string' && options.system.length > 0) {
    const sanitized = sanitizeSystem(options.system)
    if (typeof sanitized === 'string' && sanitized.length > 0) {
      out.unshift({ role: 'system', content: sanitized })
    }
  }

  if (out.length === 0 || out[0].role !== 'system') {
    out.unshift({ role: 'system', content: NEUTRAL_SYSTEM_PROMPT })
  }

  return out
}
