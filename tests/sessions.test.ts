import { expect, test } from 'claude-code/testing'

import { BUILT_IN, priceRequest } from '../hooks/pricing'
import { makeScanner, parseLogLine } from '../hooks/sessions'

// The shape of a response line in a session log, as seen in this machine's logs.
const line = (id: string, at: string, usage: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', timestamp: at, sessionId: 's', message: { id, model: 'claude-opus-5-5', usage } })

test('a response line gives its tokens, with cache writes split by lifetime', async () => {
  const parsed = parseLogLine(
    line('msg_1', '2026-10-16T17:20:01.864Z', {
      input_tokens: 2,
      cache_creation_input_tokens: 42904,
      cache_read_input_tokens: 52060,
      output_tokens: 464,
      cache_creation: { ephemeral_1h_input_tokens: 42904, ephemeral_5m_input_tokens: 0 },
    }),
  )
  expect(parsed).toEqual({
    id: 'msg_1',
    request: {
      model: 'claude-opus-5-5',
      input: 2,
      output: 464,
      cacheRead: 52060,
      cacheWrite: 0,
      cacheWrite1h: 42904,
      at: Date.parse('2026-10-16T17:20:01.864Z'),
    },
  })
})

test('lines that are not responses, or not whole, are passed over', async () => {
  expect(parseLogLine(JSON.stringify({ type: 'user', message: { content: 'hi' } }))).toBeNull()
  expect(parseLogLine('{"type":"assistant","usage":')).toBeNull()
  expect(parseLogLine('')).toBeNull()
})

const NOW = Date.parse('2026-10-16T12:00:00Z')

/** A user row of exactly `chars` characters before its newline, as a big paste leaves in a log. */
const userRow = (chars: number) => {
  const base = JSON.stringify({ type: 'user', message: { content: '' } })

  return `${base.replace('""', JSON.stringify('x'.repeat(chars - base.length)))}\n`
}

/** A response row, padded with reply text to at least `chars` characters. */
const responseRow = (id: string, chars = 0) => {
  const row = (text: string) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(NOW).toISOString(),
      message: { id, model: 'claude-opus-5-5', content: text, usage: { input_tokens: 10, output_tokens: 20 } },
    })

  return `${row('x'.repeat(Math.max(0, chars - row('').length)))}\n`
}

/** What one `responseRow` costs. */
const ROW_COST = priceRequest(BUILT_IN.models, 'claude-opus-5-5', {
  model: 'claude-opus-5-5', input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, at: NOW,
})!

/** A scanner over one project folder whose logs are `logs`; `reads` lists what each read answered, in bytes. */
const scannerOver = (logs: Record<string, string>, unreadable: string[] = [], passBytes?: number) => {
  const encoder = new TextEncoder()
  const held = new Map<string, Uint8Array>()
  const bytesOf = (name: string) => {
    const text = logs[name] ?? ''
    const bytes = held.get(text) ?? encoder.encode(text)
    held.set(text, bytes)

    return bytes
  }
  const reads: number[] = []
  const scanner = makeScanner(
    {
      list: async path =>
        path === '/p'
          ? [{ name: 'proj', kind: 'dir', size: 0, mtimeMs: NOW, isLink: false }]
          : Object.keys(logs).map(name => ({ name, kind: 'file', size: bytesOf(name).length, mtimeMs: NOW, isLink: false })),
      exists: async () => false,
      readBytes: async (path, offset, length) => {
        const name = path.replace('/p/proj/', '')
        if (unreadable.includes(name)) {
          return null
        }
        const bytes = bytesOf(name).subarray(offset, offset + length)
        reads.push(bytes.length)

        return bytes
      },
    },
    '/p',
    'me',
    passBytes,
  )

  const all = () => scanner.workSince(BUILT_IN.models, 0).all

  return { ...scanner, reads, all, responses: () => Math.round(all() / ROW_COST) }
}

/** What the scanner counts as the work of every session since the start. */
const counted = async (logs: Record<string, string>) => {
  const scanner = scannerOver(logs)
  expect(await scanner.refresh(0)).toBe(true)

  return scanner.all()
}

test('a row longer than one read is passed over, and the responses after it still count', async () => {
  const one = await counted({ 'me.jsonl': userRow(64) + responseRow('r1') })
  expect(one).toBeGreaterThan(0)
  // Just over a read, as in the review, and over two reads: the response after it counts the same.
  expect(await counted({ 'me.jsonl': userRow(4_000_100) + responseRow('r1') })).toBe(one)
  expect(await counted({ 'me.jsonl': userRow(9_000_000) + responseRow('r1') })).toBe(one)
})

test('a row that a read cuts short is read again whole, also right after a passed-over row', async () => {
  const one = await counted({ 'me.jsonl': responseRow('r1') })
  // The long row ends early in the second read; the 3.95 MB response after it runs past that read's end.
  const logs = { 'me.jsonl': userRow(4_100_000) + responseRow('r2', 3_950_000) + responseRow('r3') }
  expect(await counted(logs)).toBe(2 * one)
})

test('an over-long row still being written is passed over once it ends, and counts nothing twice', async () => {
  const one = await counted({ 'me.jsonl': responseRow('r1') })
  const whole = userRow(5_000_000)
  const logs = { 'me.jsonl': whole.slice(0, 4_500_000) }
  const scanner = scannerOver(logs)
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.workSince(BUILT_IN.models, 0).all).toBe(0)

  logs['me.jsonl'] = whole + responseRow('r1')
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.workSince(BUILT_IN.models, 0).all).toBe(one)
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.workSince(BUILT_IN.models, 0).all).toBe(one)
})

const sum = (list: number[]) => list.reduce((total, n) => total + n, 0)

test('a large log is read about once, whatever its size, and not at all while it does not change', async () => {
  const text = Array.from({ length: 60 }, (_, i) => userRow(999_000) + responseRow(`r${i}`)).join('')
  const logs = { 'me.jsonl': text }
  const scanner = scannerOver(logs)
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.responses()).toBe(60)
  // Only the row each read cuts short is read twice.
  expect(sum(scanner.reads)).toBeLessThan(1.4 * text.length)

  const before = scanner.reads.length
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.reads.length).toBe(before)

  logs['me.jsonl'] += responseRow('new')
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.reads.slice(before)).toEqual([responseRow('new').length])
  expect(scanner.responses()).toBe(61)
})

test('one pass reads a bounded amount and says it is not done; the next ones finish the scan', async () => {
  const big = userRow(9_000_000).repeat(6)
  const logs = { 'a.jsonl': big + responseRow('r1'), 'b.jsonl': big + responseRow('r2'), 'me.jsonl': responseRow('r3') }
  const scanner = scannerOver(logs, [], 60_000_000)
  expect(await scanner.refresh(0)).toBe(false)
  expect(sum(scanner.reads)).toBeLessThan(64_000_001)

  expect(await scanner.refresh(0)).toBe(false)
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.responses()).toBe(3)
  expect(sum(scanner.reads)).toBeLessThan(1.6 * 2 * big.length)
})

test('characters of several bytes, also cut by the end of a read, do not move where the next read starts', async () => {
  const wide = (text: string, count: number) => `${JSON.stringify({ type: 'user', message: { content: text.repeat(count) } })}\n`
  // Each padding puts the end of the first 4,000,000-byte read on another byte of a 4-byte character.
  for (const pad of ['', 'x', 'xx', 'xxx']) {
    const cut = `${pad}${responseRow('r1')}${wide('😀', 600_000)}${wide('😀', 600_000)}${responseRow('r2')}`
    expect(Math.round((await counted({ 'me.jsonl': `${pad}\n${cut.slice(pad.length)}` })) / ROW_COST)).toBe(2)
    // The same inside rows longer than a read, which are passed over.
    const long = `${pad}\n${wide('😀', 1_100_000)}${responseRow('r1')}${wide('é€', 1_700_000)}${responseRow('r2')}`
    expect(Math.round((await counted({ 'me.jsonl': long })) / ROW_COST)).toBe(2)
  }
})

test('a row still being written is counted once it ends, even when it was cut inside a character', async () => {
  const row = responseRow('r2').replace('"content":""', '"content":"né"')
  const logs = { 'me.jsonl': responseRow('r1') + row.slice(0, row.indexOf('é')) }
  const scanner = scannerOver(logs)
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.responses()).toBe(1)

  logs['me.jsonl'] = responseRow('r1') + row
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.responses()).toBe(2)
})

test('a log cut shorter is read again from its start', async () => {
  const logs = { 'me.jsonl': userRow(5_000) + responseRow('r1') }
  const scanner = scannerOver(logs)
  expect(await scanner.refresh(0)).toBe(true)

  logs['me.jsonl'] = responseRow('r2')
  expect(await scanner.refresh(0)).toBe(true)
  expect(scanner.responses()).toBe(2)
})

test('a log that cannot be read leaves the scan unfinished, and the other logs are read once', async () => {
  const unreadable = ['a.jsonl']
  const scanner = scannerOver({ 'a.jsonl': responseRow('r1'), 'me.jsonl': responseRow('r2') }, unreadable)
  expect(await scanner.refresh(0)).toBe(false)
  expect(await scanner.refresh(0)).toBe(false)
  expect(scanner.reads).toEqual([responseRow('r2').length])

  unreadable.pop()
  expect(await scanner.refresh(0)).toBe(true)
})
