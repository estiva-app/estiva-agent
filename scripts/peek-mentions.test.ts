/**
 * Claude names a person in a Peek message or reply (7817b5cf): `peek say` and
 * `peek reply` take `--mention`, as `file comment` and `ship comment` do. The
 * message opens with each person's `nostr:npub…` and carries their `p`, so it
 * reaches them as a mention. A body naming anybody `--mention` does not list,
 * or a `--mention` naming somebody outside the workspace, publishes nothing.
 *
 * Offline, over an in-memory relay holding one team that lists one topic, with
 * QA-2's opening comment on it. Asserted on what would reach the relay.
 */
import { createHash } from 'node:crypto'
import { encodeNpub, type SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { withListRead } from './list-read'
import { peekApp } from '../lib/agent/apps/peek'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const RELAY_KEY = 'b'.repeat(64)
const QA2 = 'c'.repeat(64)
const QA1 = 'd'.repeat(64)
const OUTSIDER = 'e'.repeat(64)
const FOLDER = '11111111-2222-4333-8444-555555555555'
const TOPIC = `30840:${SELF}:22222222-2222-4333-8444-555555555555`

let seq = 0
const event = (kind: number, tagList: string[][], content = '', pubkey = SELF, created_at = 1_760_000_000 + seq): SignedEvent =>
  ({ id: createHash('sha256').update(`${seq++}`).digest('hex'), pubkey, created_at, kind, tags: tagList, content, sig: '' }) as SignedEvent

/** A relay answering NIP-01 filters over `events`, keeping and recording what is published. */
function relay(events: SignedEvent[]) {
  const published: SignedEvent[] = []
  const values = (e: SignedEvent, name: string) => e.tags.filter((t) => t[0] === name).map((t) => t[1])
  const matches = (e: SignedEvent, filter: Record<string, unknown>) =>
    (!Array.isArray(filter.ids) || filter.ids.includes(e.id)) &&
    (!Array.isArray(filter.kinds) || filter.kinds.includes(e.kind)) &&
    (!Array.isArray(filter.authors) || filter.authors.includes(e.pubkey)) &&
    Object.entries(filter).every(([key, wanted]) => !key.startsWith('#') || (wanted as string[]).some((v) => values(e, key.slice(1)).includes(v)))
  const nip01 = async (filters: Record<string, unknown>[]) => {
    const found = new Map<string, SignedEvent>()
    for (const filter of filters) {
      const hits = events.filter((e) => matches(e, filter)).sort((a, b) => b.created_at - a.created_at)
      for (const e of typeof filter.limit === 'number' ? hits.slice(0, filter.limit) : hits) found.set(e.id, e)
    }
    return [...found.values()]
  }
  const queryAll = withListRead(() => events, nip01)
  const context = {
    relayUrl: 'https://estiva.example',
    relay: { queryAll, publish: async (e: SignedEvent) => (published.push(e), events.push(e), { ok: true, eventId: e.id }) },
    signer: { pubkey: SELF, sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e) + seq++).digest('hex'), sig: '' }) },
  } as unknown as AgentContext
  return { context, published }
}

const run = (name: string, context: AgentContext, positional: string[], flags: Record<string, string>) =>
  peekApp.commands.find((command) => command.name === name)!.run(context, { positional, flags } as never) as Promise<Record<string, any>>
const refusal = (promise: Promise<unknown>) => promise.then(() => '', (error: Error) => error.message)
const ps = (e: SignedEvent | undefined) => e?.tags.filter((t) => t[0] === 'p').map((t) => t[1]) ?? []

const opening = event(1111, [['A', TOPIC], ['K', '30840'], ['P', SELF], ['a', TOPIC], ['k', '30840'], ['p', SELF], ['h', FOLDER]], 'Who opens the page?', QA2)
const workspace = () =>
  relay([
    // The relay's member list (NIP-43): QA-1, QA-2 and the agent, not OUTSIDER.
    event(13534, [['member', SELF, 'member'], ['member', QA1, 'member'], ['member', QA2, 'member']], '', RELAY_KEY),
    event(39000, [['d', FOLDER], ['name', 'QA']], '', RELAY_KEY),
    event(30890, [['d', FOLDER], ['a', TOPIC]], '', RELAY_KEY),
    event(30840, [['d', TOPIC.split(':')[2]], ['title', 'Planning'], ['h', FOLDER]]),
    opening,
  ])

{
  const { context, published } = workspace()
  const answer = await run('say', context, ['Planning'], { body: 'Can you look at this?', mention: QA1 })
  const [said] = published
  check('peek say --mention publishes one comment on the topic', published.length === 1 && said.kind === 1111 && said.tags.some((t) => t[0] === 'A' && t[1] === TOPIC), JSON.stringify(published.map((e) => e.kind)))
  check('…opening with the person’s nostr:npub', said?.content === `nostr:${encodeNpub(QA1)} Can you look at this?`, said?.content)
  check('…and tagging them in p, so they are notified', ps(said).includes(QA1), JSON.stringify(ps(said)))
  check('…and the answer says whom it named', JSON.stringify(answer.mentioned) === JSON.stringify([QA1]), JSON.stringify(answer.mentioned))
}

{
  const { context, published } = workspace()
  const answer = await run('reply', context, ['Planning', opening.id], { body: 'Over to you.', mention: encodeNpub(QA1) })
  const [replied] = published
  check('peek reply --mention (by npub) publishes one reply under the opening comment', published.length === 1 && replied.tags.some((t) => t[0] === 'e' && t[1] === opening.id), JSON.stringify(replied?.tags))
  check('…naming the person in its text and its p', replied?.content.startsWith(`nostr:${encodeNpub(QA1)} `) === true && ps(replied).includes(QA1), JSON.stringify({ content: replied?.content, p: ps(replied) }))
  check('…and the answer says whom it named', JSON.stringify(answer.mentioned) === JSON.stringify([QA1]), JSON.stringify(answer.mentioned))
}

{
  const { context, published } = workspace()
  const already = `nostr:${encodeNpub(QA1)} can you look?`
  await run('say', context, ['Planning'], { body: already, mention: QA1 })
  check('a body that already names the person is posted as written', published[0]?.content === already, published[0]?.content)
}

{
  const { context, published } = workspace()
  const copied = await refusal(run('say', context, ['Planning'], { body: `Ask nostr:${encodeNpub(QA2)} too.`, mention: QA1 }))
  check('a body naming somebody --mention does not list is refused', copied.includes('whom --mention does not name') && copied.includes('Nothing was published'), copied)
  const bare = await refusal(run('reply', context, ['Planning', opening.id], { body: `Ask nostr:${encodeNpub(QA2)}.` }))
  check('…as is one naming anybody with no --mention at all', bare.includes('whom --mention does not name'), bare)
  const outsider = await refusal(run('say', context, ['Planning'], { body: 'Hello.', mention: OUTSIDER }))
  check('a --mention naming somebody outside the workspace is refused', outsider.includes('is not a member of this workspace'), outsider)
  const byName = await refusal(run('reply', context, ['Planning', opening.id], { body: 'Hello.', mention: 'Katerina Novak' }))
  check('a display name is never matched', byName.includes('A display name is never matched'), byName)
  check('…and none of them published anything', published.length === 0, JSON.stringify(published.map((e) => e.content)))
}

console.log(failures ? `\n${failures} failed.` : '\nAll peek mention checks passed.')
process.exit(failures ? 1 : 0)
