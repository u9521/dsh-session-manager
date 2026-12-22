import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MESSAGE_BUCKET_MAX_BYTES,
  TITLE_BUCKET_MAX_BYTES,
  TOOL_CALL_ARGS_MAX_BYTES,
  TOOL_CALL_BUCKET_MAX_BYTES,
  TOOL_RESULT_BUCKET_MAX_BYTES,
  TOOL_RESULT_ENTRY_MAX_BYTES,
  denoiseText,
  estimateBucketsIndexBytes,
  extractSessionBuckets,
  type RawSessionExtractInput,
} from '../src/server/query/extractor.ts'

function makeSession(
  events: RawSessionExtractInput['events'],
  overrides: Partial<RawSessionExtractInput> = {},
): RawSessionExtractInput {
  return {
    sessionId: 'sess-1',
    workspaceId: 'ws-1',
    cwd: '/tmp/ws-1',
    title: 'Test Session',
    origin: null,
    parentSession: null,
    createdAt: 1000,
    isSeeded: false,
    delegationDepth: null,
    agentPreset: null,
    version: 4,
    revision: 'rev-1',
    live: false,
    persisted: true,
    events,
    ...overrides,
  }
}

test('denoiseText strips base64 data URIs, long opaque blobs, and control chars', () => {
  const b64 = `data:image/png;base64,${'A'.repeat(120)}`
  const blob = 'x'.repeat(300)
  const res = denoiseText(`before\u0000${b64} middle ${blob} after\u0007end`)
  assert.equal(res.text, 'before middle after end')
  assert.ok(res.droppedChars >= b64.length + blob.length)

  const shortIdent = `prefix_${'a'.repeat(80)}`
  assert.equal(denoiseText(shortIdent).text, shortIdent)
})

test('extractSessionBuckets deduplicates embedded tool-call blocks and tool/call events', () => {
  const session = makeSession([
    {
      seq: 1,
      type: 'assistant/message',
      time: 1001,
      turn: 1,
      data: {
        turn: 1,
        message: {
          content: [
            { type: 'text', text: 'Let me check that file.' },
            {
              type: 'tool-call',
              id: 'call-1',
              name: 'read_file',
              arguments: { path: 'src/index.ts' },
            },
            {
              type: 'tool-call',
              name: 'grep_search',
              arguments: 'needle',
            },
          ],
        },
      },
    },
    {
      seq: 2,
      type: 'tool/call',
      time: 1002,
      turn: 1,
      data: {
        turn: 1,
        callId: 'call-1',
        name: 'read_file',
        arguments: { path: 'src/index.ts' },
      },
    },
    {
      seq: 3,
      type: 'tool/call',
      time: 1003,
      turn: 1,
      toolName: 'grep_search',
      toolArgs: 'needle',
    },
    {
      seq: 4,
      type: 'tool/call',
      time: 1004,
      turn: 2,
      toolName: 'grep_search',
      toolArgs: 'needle',
    },
  ])

  const buckets = extractSessionBuckets(session)
  assert.equal(buckets.dedupedToolCallCount, 2)
  assert.equal(buckets.toolCall.match(/read_file/g)?.length, 1)
  assert.equal(buckets.toolCall.match(/grep_search/g)?.length, 2)
  assert.equal(buckets.toolResultIndexed, false)
  assert.equal(buckets.toolResult, '')
  assert.equal(buckets.lastIndexedSeq, 4)
  assert.equal(buckets.eventCount, 4)
})

test('extractSessionBuckets caps tool-call args at 2 KiB and excludes tool/result by default', () => {
  const longArgs = Array.from({ length: 400 }, (_, i) => `arg${i}`).join(' ')
  const longResultHead = `HEAD_MARKER ${Array.from({ length: 900 }, (_, i) => `h${i}`).join(' ')}`
  const longResultTail = `${Array.from({ length: 400 }, (_, i) => `t${i}`).join(' ')} TAIL_MARKER`
  const session = makeSession([
    {
      seq: 1,
      type: 'tool/call',
      time: 1001,
      turn: 1,
      callId: 'c-big',
      toolName: 'custom_long_tool_name',
      toolArgs: longArgs,
    },
    {
      seq: 2,
      type: 'tool/result',
      time: 1002,
      turn: 1,
      data: {
        turn: 1,
        message: {
          isError: true,
          content: [
            { type: 'text', text: `${longResultHead} ${longResultTail}` },
          ],
        },
        error: { name: 'ReadError', code: 'ENOENT', message: 'missing file' },
      },
    },
  ])

  const defaultBuckets = extractSessionBuckets(session)
  assert.equal(defaultBuckets.toolResult, '')
  assert.equal(defaultBuckets.toolResultIndexed, false)
  assert.ok(defaultBuckets.toolCall.startsWith('custom_long_tool_name '))
  assert.ok(
    Buffer.byteLength(defaultBuckets.toolCall, 'utf8') <=
      TOOL_CALL_ARGS_MAX_BYTES +
        Buffer.byteLength('custom_long_tool_name ', 'utf8'),
  )

  const withResults = extractSessionBuckets(session, {
    includeToolResult: true,
  })
  assert.equal(withResults.toolResultIndexed, true)
  assert.ok(
    Buffer.byteLength(withResults.toolResult, 'utf8') <=
      TOOL_RESULT_ENTRY_MAX_BYTES,
  )
  assert.ok(withResults.toolResult.includes('ReadError'))
  assert.ok(withResults.toolResult.includes('ENOENT'))
  assert.ok(withResults.toolResult.includes('HEAD_MARKER'))
  assert.ok(withResults.toolResult.includes('TAIL_MARKER'))
})

test('extractSessionBuckets enforces bucket budgets and prioritizes checkpoints and errors', () => {
  const longTitle = '标'.repeat(800)
  const chunk = Array.from({ length: 1200 }, (_, i) => `word${i}`).join(' ')
  const events: RawSessionExtractInput['events'] = [
    {
      seq: 1,
      type: 'user/message',
      time: 1001,
      turn: 1,
      text: `OLDEST_TURN_TOKEN ${chunk}`,
    },
    {
      seq: 2,
      type: 'compaction/summary',
      time: 1002,
      turn: 2,
      isCompactionCheckpoint: true,
      text: 'COMPACTION_CHECKPOINT_SUMMARY key architecture decision',
    },
  ]
  for (let t = 3; t <= 48; t += 1) {
    events.push({
      seq: t,
      type: 'assistant/message',
      time: 1000 + t,
      turn: t,
      text: `TURN_${t}_TOKEN ${chunk}`,
    })
  }
  for (let t = 1; t <= 45; t += 1) {
    events.push({
      seq: 100 + t,
      type: 'tool/call',
      time: 2000 + t,
      turn: t,
      callId: `tc-${t}`,
      toolName: `tool_${t}`,
      toolArgs: Array.from({ length: 400 }, (_, i) => `p${t}_${i}`).join(' '),
    })
  }
  events.push({
    seq: 200,
    type: 'tool/result',
    time: 3000,
    turn: 1,
    isError: true,
    errorCode: 'E_CRITICAL_EARLY',
    text: 'critical early failure output',
  })
  for (let t = 2; t <= 45; t += 1) {
    events.push({
      seq: 200 + t,
      type: 'tool/result',
      time: 3000 + t,
      turn: t,
      text: `NORMAL_RES_${t} ${Array.from({ length: 800 }, (_, i) => `r${t}_${i}`).join(' ')}`,
    })
  }

  const buckets = extractSessionBuckets(
    makeSession(events, { title: longTitle }),
    { includeToolResult: true },
  )

  assert.ok(Buffer.byteLength(buckets.title, 'utf8') <= TITLE_BUCKET_MAX_BYTES)
  assert.ok(
    Buffer.byteLength(buckets.message, 'utf8') <= MESSAGE_BUCKET_MAX_BYTES,
  )
  assert.ok(
    Buffer.byteLength(buckets.toolCall, 'utf8') <= TOOL_CALL_BUCKET_MAX_BYTES,
  )
  assert.ok(
    Buffer.byteLength(buckets.toolResult, 'utf8') <=
      TOOL_RESULT_BUCKET_MAX_BYTES,
  )

  assert.ok(buckets.message.includes('COMPACTION_CHECKPOINT_SUMMARY'))
  assert.ok(buckets.message.includes('TURN_48_TOKEN'))
  assert.ok(!buckets.message.includes('OLDEST_TURN_TOKEN'))

  assert.ok(buckets.toolCall.includes('tool_45'))
  assert.ok(buckets.toolResult.includes('E_CRITICAL_EARLY'))
  assert.ok(buckets.toolResult.includes('NORMAL_RES_45'))

  const estimate = estimateBucketsIndexBytes(buckets, {
    sessionId: 'sess-1',
    title: buckets.title,
  })
  assert.ok(estimate > 0)
})
