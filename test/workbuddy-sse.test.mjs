import assert from 'node:assert/strict'
import { readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { readSse, SSE_DONE } from '#platforms/workbuddy/shared/sse/sse'
import { classifyEnding, isToolCallReason } from '#platforms/workbuddy/shared/sse/endings'
import { continuationMessages, mergeUsage, RECOVERY_ROUNDS, shiftChunk } from '#platforms/workbuddy/shared/sse/recovery'
import {
  NEUTRAL_SYSTEM_PROMPT,
  normalizeOpenAiMessages,
  sanitizeSystem
} from '#platforms/workbuddy/shared/sse/openai-input'

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url))

function listAllFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...listAllFiles(full))
    else out.push(full)
  }
  return out
}

function makeTrackedResponse(chunks) {
  const encoder = new TextEncoder()
  let index = 0
  let cancelled = false
  let released = false
  const reader = {
    async read() {
      if (index >= chunks.length) return { done: true, value: undefined }
      const value = encoder.encode(chunks[index++])
      return { done: false, value }
    },
    async cancel() {
      cancelled = true
    },
    releaseLock() {
      released = true
    }
  }
  return {
    response: { body: { getReader: () => reader } },
    stats: () => ({ cancelled, released })
  }
}

test('workbuddy/sse readSse frames split data lines, handles [DONE], tracks stats, and cancels/releases reader', async () => {
  const tracked = makeTrackedResponse([
    ': keepalive\nevent: message\n\ndata: {"id":1,"delta":"hel',
    'lo"}\n\ndata: {"id":2}\ndata: [DONE]\ndata: {"ignored":true}\n'
  ])
  const state = { receivedBytes: 0, lastDataAt: 0 }
  const events = []
  for await (const item of readSse(tracked.response, state)) {
    events.push(item)
  }
  assert.deepEqual(events, ['{"id":1,"delta":"hello"}', '{"id":2}', SSE_DONE])
  assert.ok(state.receivedBytes > 0)
  assert.ok(state.lastDataAt > 0)
  assert.deepEqual(tracked.stats(), { cancelled: true, released: true })

  const early = makeTrackedResponse(['data: one\n', 'data: two\n'])
  const earlyEvents = []
  for await (const item of readSse(early.response, { receivedBytes: 0, lastDataAt: 0 })) {
    earlyEvents.push(item)
    break
  }
  assert.deepEqual(earlyEvents, ['one'])
  assert.deepEqual(early.stats(), { cancelled: true, released: true })
})

test('workbuddy/endings enforces full 8-step classification precedence and omits undefined keys', () => {
  const cases = [
    {
      name: 'orphanCalls beats everything else',
      input: { streamEnded: true, finishReason: 'stop', argsTruncated: false, orphanCalls: 1, blockCount: 2, hasTools: true },
      expectedKind: 'error',
      expectedCode: 'TRANSPORT'
    },
    {
      name: 'cut stream when neither [DONE] nor finishReason',
      input: { streamEnded: false, finishReason: undefined, argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'error',
      expectedCode: 'TRANSPORT',
      expectedNote: 'cut'
    },
    {
      name: 'args-cut when argsTruncated and !streamEnded',
      input: { streamEnded: false, finishReason: 'tool_calls', argsTruncated: true, orphanCalls: 0, blockCount: 1, hasTools: true },
      expectedKind: 'error',
      expectedCode: 'TRANSPORT',
      expectedNote: 'args-cut'
    },
    {
      name: 'args-budget when argsTruncated and streamEnded',
      input: { streamEnded: true, finishReason: 'length', argsTruncated: true, orphanCalls: 0, blockCount: 1, hasTools: true },
      expectedKind: 'max-tokens',
      expectedNote: 'args-budget'
    },
    {
      name: 'refusal maps to INVALID_REQUEST',
      input: { streamEnded: true, finishReason: 'refusal', argsTruncated: false, orphanCalls: 0, blockCount: 0, hasTools: false },
      expectedKind: 'error',
      expectedCode: 'INVALID_REQUEST'
    },
    {
      name: 'content_filter maps to INVALID_REQUEST',
      input: { streamEnded: true, finishReason: 'content_filter', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'error',
      expectedCode: 'INVALID_REQUEST'
    },
    {
      name: 'error finishReason maps to TRANSPORT',
      input: { streamEnded: true, finishReason: 'error', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'error',
      expectedCode: 'TRANSPORT'
    },
    {
      name: 'empty blockCount with length maps to empty-budget',
      input: { streamEnded: true, finishReason: 'length', argsTruncated: false, orphanCalls: 0, blockCount: 0, hasTools: false },
      expectedKind: 'max-tokens',
      expectedNote: 'empty-budget'
    },
    {
      name: 'empty blockCount with stop maps to EMPTY_RESPONSE',
      input: { streamEnded: true, finishReason: 'stop', argsTruncated: false, orphanCalls: 0, blockCount: 0, hasTools: false },
      expectedKind: 'error',
      expectedCode: 'EMPTY_RESPONSE'
    },
    {
      name: 'hasTools maps to tool-calls',
      input: { streamEnded: true, finishReason: 'stop', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: true },
      expectedKind: 'tool-calls'
    },
    {
      name: 'tool_use finishReason maps to tool-calls',
      input: { streamEnded: true, finishReason: 'tool_use', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'tool-calls'
    },
    {
      name: 'max_tokens with content maps to budget',
      input: { streamEnded: true, finishReason: 'max_tokens', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'max-tokens',
      expectedNote: 'budget'
    },
    {
      name: 'done without finishReason maps to stop with note',
      input: { streamEnded: true, finishReason: undefined, argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'stop',
      expectedNote: 'done-without-reason'
    },
    {
      name: 'ordinary stop omits optional note and failure',
      input: { streamEnded: true, finishReason: 'stop', argsTruncated: false, orphanCalls: 0, blockCount: 1, hasTools: false },
      expectedKind: 'stop',
      strictNoOptionalKeys: true
    }
  ]

  for (const c of cases) {
    const res = classifyEnding(c.input, 'workbuddy-cn')
    assert.equal(res.kind, c.expectedKind, c.name)
    if (c.expectedCode) {
      assert.equal(res.failure?.code, c.expectedCode, c.name)
    }
    if (c.expectedNote !== undefined) {
      assert.equal(res.note, c.expectedNote, c.name)
    }
    if (c.strictNoOptionalKeys) {
      assert.equal(Object.hasOwn(res, 'note'), false)
      assert.equal(Object.hasOwn(res, 'failure'), false)
    }
  }

  assert.equal(isToolCallReason('tool_calls'), true)
  assert.equal(isToolCallReason('tool_use'), true)
  assert.equal(isToolCallReason('function_call'), true)
  assert.equal(isToolCallReason('stop'), false)
  assert.equal(isToolCallReason(undefined), false)
})

test('workbuddy/recovery exports RECOVERY_ROUNDS, shiftChunk, mergeUsage, and continuationMessages', () => {
  assert.equal(RECOVERY_ROUNDS, 1)

  const c1 = { type: 'text-delta', index: 2, text: 'abc' }
  assert.deepEqual(shiftChunk(c1, 5), { type: 'text-delta', index: 7, text: 'abc' })
  assert.equal(c1.index, 2)
  const noIndex = { type: 'finish' }
  assert.equal(shiftChunk(noIndex, 5), noIndex)

  assert.equal(mergeUsage(undefined, undefined), undefined)
  assert.deepEqual(mergeUsage(undefined, { inputTokens: 10, outputTokens: 5 }), { inputTokens: 10, outputTokens: 5 })
  assert.deepEqual(mergeUsage({ inputTokens: 10, outputTokens: 5 }, undefined), { inputTokens: 10, outputTokens: 5 })
  assert.deepEqual(
    mergeUsage(
      { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 },
      { inputTokens: 3, outputTokens: 4, reasoningTokens: 6 }
    ),
    { inputTokens: 13, outputTokens: 9, cacheReadTokens: 2, reasoningTokens: 6 }
  )
  const noOptional = mergeUsage({ inputTokens: 1, outputTokens: 2 }, { inputTokens: 3, outputTokens: 4 })
  assert.equal(Object.hasOwn(noOptional, 'cacheReadTokens'), false)
  assert.equal(Object.hasOwn(noOptional, 'reasoningTokens'), false)

  const longDraft = 'x'.repeat(4500)
  const contText = continuationMessages({ sawText: true, text: longDraft, reasoning: 'r' })
  assert.equal(contText.length, 1)
  assert.equal(contText[0].role, 'user')
  assert.ok(contText[0].content[0].text.includes(JSON.stringify('x'.repeat(4000))))

  const contReasoning = continuationMessages({ sawText: false, text: '', reasoning: 'draft reasoning' })
  assert.ok(contReasoning[0].content[0].text.includes('draft reasoning'))
})

test('workbuddy/openai-input validates inputs, rewrites developer/system, preserves multimodal/tools/reasoning, and has no wire.js', () => {
  assert.equal(NEUTRAL_SYSTEM_PROMPT, 'You are a helpful assistant.')
  assert.equal(sanitizeSystem(123), 123)
  assert.equal(
    sanitizeSystem('Welcome to DeepSeek Harness. Files must be explicitly referenced. Relative paths resolve from the workspace root.'),
    'Welcome to this harness. Files must be explicitly referenced.\nRelative paths resolve from the workspace root.'
  )

  for (const bad of [null, undefined, 'hello', 42, {}]) {
    assert.throws(() => normalizeOpenAiMessages(bad), TypeError)
  }
  for (const badItem of [null, 'str', 123, ['nested']]) {
    assert.throws(() => normalizeOpenAiMessages([badItem]), TypeError)
  }

  assert.deepEqual(normalizeOpenAiMessages([]), [
    { role: 'system', content: NEUTRAL_SYSTEM_PROMPT }
  ])

  const input = [
    {
      role: 'developer',
      content: [
        { type: 'text', text: 'Inside DeepSeek Harness. ' },
        null,
        { type: 'text', text: 'explicitly referenced. Relative paths resolve from the workspace root' }
      ]
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this image' },
        { type: 'image_url', image_url: { url: 'https://example.invalid/a.png', detail: 'high' } }
      ]
    },
    {
      role: 'assistant',
      content: null,
      reasoning_content: '',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }
      ]
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'read_file',
      content: null
    },
    {
      role: 'assistant',
      content: 'Done.',
      reasoning_content: 'Checked file.'
    }
  ]
  const snapshot = structuredClone(input)
  const normalized = normalizeOpenAiMessages(input)
  assert.deepEqual(input, snapshot, 'normalizeOpenAiMessages must not mutate caller messages')

  assert.equal(normalized[0].role, 'system')
  assert.equal(
    normalized[0].content,
    'Inside this harness. explicitly referenced.\nRelative paths resolve from the workspace root'
  )
  assert.equal(normalized[0].content.includes('null'), false)

  assert.equal(normalized[1].role, 'user')
  assert.deepEqual(normalized[1].content, [
    { type: 'text', text: 'Look at this image' },
    { type: 'image_url', image_url: { url: 'https://example.invalid/a.png', detail: 'high' } }
  ])

  assert.equal(normalized[2].role, 'assistant')
  assert.equal(normalized[2].content, null)
  assert.equal(Object.hasOwn(normalized[2], 'reasoning_content'), false)
  assert.equal(normalized[2].tool_calls[0].id, 'call_1')

  assert.equal(normalized[3].role, 'tool')
  assert.equal(normalized[3].tool_call_id, 'call_1')
  assert.equal(normalized[3].name, 'read_file')
  assert.equal(normalized[3].content, '')

  assert.equal(normalized[4].role, 'assistant')
  assert.equal(normalized[4].content, 'Done.')
  assert.equal(normalized[4].reasoning_content, 'Checked file.')

  const emptySystemDropped = normalizeOpenAiMessages([
    { role: 'system', content: '' },
    { role: 'developer', content: [{ type: 'text', text: '' }] },
    { role: 'user', content: 'hi' }
  ])
  assert.deepEqual(emptySystemDropped, [
    { role: 'system', content: NEUTRAL_SYSTEM_PROMPT },
    { role: 'user', content: 'hi' }
  ])

  const withOptSystem = normalizeOpenAiMessages(
    [{ role: 'user', content: 'ping' }],
    { system: 'DeepSeek Harness rules.' }
  )
  assert.deepEqual(withOptSystem, [
    { role: 'system', content: 'this harness rules.' },
    { role: 'user', content: 'ping' }
  ])

  const srcFiles = listAllFiles(join(ROOT_DIR, 'src'))
  assert.equal(srcFiles.some((f) => basename(f) === 'wire.js'), false)
})
