/**
 * A rate-limit refusal is waited out by the agent, not by whoever ran it (ANA-4).
 *
 * Offline: the relay is a fake transport answering the way buzz does when a
 * key has spent its minute (`rate-limited: quota exceeded; retry in Ns`).
 * Waits are never slept: the read's wait is a recorded seam, and the write's
 * (the protocol's own `setTimeout`) is run at once by a stubbed timer.
 *
 *   npx tsx scripts/rate-limit.test.ts
 */
import type { FetchLike, SignedEvent } from '@estiva-app/protocol'
import { failureLine } from '../lib/agent/cli'
import { AgentRelay, RATE_LIMIT_WAIT_MS } from '../lib/agent/rate-limit'
import { secretKeySigner } from '../lib/nostr/signer'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SIGNER = secretKeySigner('11'.repeat(32))
const EVENT: SignedEvent = { id: 'e'.repeat(64), pubkey: 'a'.repeat(64), created_at: 0, kind: 1, tags: [], content: '', sig: 'f'.repeat(128) }
const LIMITED = (seconds: number) => ({ status: 429, body: { error: `rate-limited: quota exceeded; retry in ${seconds}s` } })

/** A relay answering each request with the next scripted answer, and counting them by path. */
function relayAnswering(answers: { status: number; body: unknown }[]) {
  const asked: string[] = []
  const fetch: FetchLike = async (url) => {
    asked.push(new URL(url).pathname)
    const next = answers.shift() ?? { status: 200, body: [] }
    return { status: next.status, text: async () => JSON.stringify(next.body) }
  }
  return { fetch, asked }
}

function agentRelay(fetch: FetchLike, waits: number[], writeWaits: string[] = []) {
  return new AgentRelay('http://relay.test', SIGNER, {
    fetch,
    sleep: async (ms) => void waits.push(ms),
    onWait: () => {},
    onWriteWait: () => void writeWaits.push('waiting'),
  })
}

console.log('— a read refused for the rate limit —')
{
  const { fetch, asked } = relayAnswering([LIMITED(12), { status: 200, body: [EVENT] }])
  const waits: number[] = []
  const events = await agentRelay(fetch, waits).query([{ kinds: [1] }])
  check('is asked again and answers', events.length === 1 && events[0]?.id === EVENT.id, `${asked.length} requests`)
  check('after the wait the relay named', waits.length === 1 && waits[0]! >= 12_000 && waits[0]! <= 13_000, `${waits}`)
  check('exactly once more', asked.length === 2)
}
{
  const { fetch, asked } = relayAnswering([LIMITED(3), LIMITED(3), { status: 200, body: [EVENT] }])
  const waits: number[] = []
  const failed = await agentRelay(fetch, waits).query([{ kinds: [1] }]).then(() => undefined, (error: unknown) => error)
  check('refused twice, it fails in the relay’s words, after one wait', asked.length === 2 && waits.length === 1 && /rate-limited: quota exceeded/.test(String(failed)))
}
{
  // queryAll pages through `query`, and the times read is its own: each read path waits.
  const { fetch } = relayAnswering([LIMITED(2), { status: 200, body: { times: [] } }])
  const waits: number[] = []
  const times = await agentRelay(fetch, waits).queryTimes([{ kinds: [1] }])
  check('the times read waits too', Array.isArray(times) && waits.length === 1)
}
{
  const { fetch } = relayAnswering([LIMITED(2), { status: 200, body: [EVENT] }])
  const waits: number[] = []
  const all = await agentRelay(fetch, waits).queryAll([{ kinds: [1] }])
  check('a paged read waits too', all.length === 1 && waits.length === 1)
}

console.log('— a wait longer than the agent sits through —')
{
  const seconds = RATE_LIMIT_WAIT_MS / 1_000 + 20
  const { fetch, asked } = relayAnswering([LIMITED(seconds), { status: 200, body: [EVENT] }])
  const waits: number[] = []
  const failed = await agentRelay(fetch, waits).query([{ kinds: [1] }]).then(() => undefined, (error: unknown) => error)
  const line = failureLine(failed)
  check('fails at once, without waiting', asked.length === 1 && waits.length === 0)
  check('in one line with the seconds to wait', !line.includes('\n') && line.includes(`${seconds} s`), line)
}

console.log('— another refusal is not waited —')
{
  const { fetch, asked } = relayAnswering([{ status: 403, body: { error: 'restricted: not a member' } }])
  const waits: number[] = []
  const failed = await agentRelay(fetch, waits).query([{ kinds: [1] }]).then(() => undefined, (error: unknown) => error)
  check('fails as before', asked.length === 1 && waits.length === 0 && /restricted/.test(String(failed)))
}

console.log('— a write refused for the rate limit —')
{
  const { fetch, asked } = relayAnswering([
    { status: 200, body: { accepted: false, message: 'rate-limited: quota exceeded; retry in 7s' } },
    { status: 200, body: { accepted: true, event_id: EVENT.id } },
  ])
  const writeWaits: string[] = []
  const timers: number[] = []
  const realSetTimeout = globalThis.setTimeout
  // The protocol's write wait is a timer: run it at once, and record how long it asked for.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    timers.push(ms ?? 0)
    return realSetTimeout(fn, 0)
  }) as typeof setTimeout
  try {
    const result = await agentRelay(fetch, [], writeWaits).publish(EVENT)
    check('is sent again and taken', result.ok === true && asked.filter((p) => p === '/events').length === 2, JSON.stringify(result))
    check('after the wait the relay named', timers.some((ms) => ms >= 7_000 && ms <= 8_000), `${timers}`)
    check('and says it is waiting', writeWaits.length === 1)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

if (failures) {
  console.log(`\n${failures} failed`)
  process.exit(1)
}
console.log('\nall passed')
