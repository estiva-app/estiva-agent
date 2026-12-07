/**
 * A rate-limit refusal is waited out by the agent, not by whoever ran it (ANA-4).
 *
 * Offline: the relay is a fake transport answering the way buzz does when a
 * key has spent its minute (`rate-limited: quota exceeded; retry in Ns`).
 * Waits are never slept: each is recorded through the relay's `sleep` seam.
 *
 *   npx tsx scripts/rate-limit.test.ts
 */
import type { FetchLike, SignedEvent } from '@estiva-app/protocol'
import { failureLine } from '../lib/agent/cli'
import { AgentRelay, RATE_LIMIT_WAIT_MS, waitLine } from '../lib/agent/rate-limit'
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

/** An agent relay whose waits are recorded, never slept; `lines` gets what it would print on stderr. */
function agentRelay(fetch: FetchLike, waits: number[], lines: string[] = []) {
  return new AgentRelay('http://relay.test', SIGNER, {
    fetch,
    sleep: async (ms) => void waits.push(ms),
    onWait: (ms) => void lines.push(waitLine(ms)),
  })
}

const WRITE_LIMITED = (seconds: number) => ({ status: 200, body: { accepted: false, message: `rate-limited: quota exceeded; retry in ${seconds}s` } })
const TAKEN = { status: 200, body: { accepted: true, event_id: EVENT.id } }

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
  const { fetch, asked } = relayAnswering([WRITE_LIMITED(7), TAKEN])
  const waits: number[] = []
  const lines: string[] = []
  const result = await agentRelay(fetch, waits, lines).publish(EVENT)
  check('is sent again and taken', result.ok === true && asked.filter((p) => p === '/events').length === 2, JSON.stringify(result))
  check('after the wait the relay named', waits.length === 1 && waits[0]! >= 7_000 && waits[0]! <= 8_000, `${waits}`)
  check('and says it is waiting, in one line with the seconds', lines.length === 1 && /waiting [78] s, then sending again/.test(lines[0]!), lines.join(' | '))
}
{
  const { fetch, asked } = relayAnswering([WRITE_LIMITED(RATE_LIMIT_WAIT_MS / 1_000 + 20), TAKEN])
  const waits: number[] = []
  const failed = await agentRelay(fetch, waits).publish(EVENT).then(() => undefined, (error: unknown) => error)
  check('a write asked to wait past the cap fails at once, with the seconds', asked.length === 1 && waits.length === 0 && failureLine(failed).includes('90 s'), failureLine(failed))
}

console.log('— one command, one budget —')
{
  // A read waits 50 s; the write after it, told 30 s more, would take the command past the cap.
  const { fetch, asked } = relayAnswering([LIMITED(50), { status: 200, body: [EVENT] }, WRITE_LIMITED(30), TAKEN])
  const waits: number[] = []
  const relay = agentRelay(fetch, waits)
  await relay.query([{ kinds: [1] }])
  const failed = await relay.publish(EVENT).then(() => undefined, (error: unknown) => error)
  check('the second wait fails at once instead of outlasting the command', waits.length === 1 && asked.length === 3 && failureLine(failed).includes('30 s more'), failureLine(failed))
  check('and says how long the command already waited', /already waited 5\d s of the 70 s/.test(failureLine(failed)), failureLine(failed))
}
{
  // Eight reads refused together, as a paged read sends them: one wait, one line.
  const { fetch } = relayAnswering([LIMITED(9), LIMITED(9), LIMITED(9)])
  const waits: number[] = []
  const lines: string[] = []
  const relay = agentRelay(fetch, waits, lines)
  const answers = await Promise.all([1, 2, 3].map((kind) => relay.query([{ kinds: [kind] }])))
  check('reads refused together share one wait and one line', answers.length === 3 && waits.length === 1 && lines.length === 1, `${waits.length} waits`)
}

if (failures) {
  console.log(`\n${failures} failed`)
  process.exit(1)
}
console.log('\nall passed')
