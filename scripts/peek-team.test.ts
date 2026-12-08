/**
 * Changing a team through the agent (CLAU-3): `peek add-member`, `rename-team`,
 * `mark-space` and `unmark-space`, asserted on the signed event that would
 * reach the relay, and on the one line a refusal prints.
 *
 * Offline, over an in-memory relay. Whether the agent may make the change is
 * the relay's answer (CLAU-1); here the relay accepts, or refuses as buzz does
 * when the person the agent works for is not in the team.
 */
import { createHash } from 'node:crypto'
import type { SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { timesRead, withListRead } from './list-read'
import { peekApp } from '../lib/agent/apps/peek'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const RELAY_KEY = 'b'.repeat(64)
const QA2 = 'c'.repeat(64)
const OUTSIDER = 'd'.repeat(64)
const MIKY = 'e'.repeat(64)
const HQ = '11111111-2222-3333-4444-555555555555'
const OTHER = '66666666-7777-8888-9999-000000000000'
const PROJECT_TALK = '12121212-3434-5656-7878-909090909090'
const LAUNCH = `30840:${SELF}:t1`
const ELSEWHERE = `30840:${SELF}:t2`
const tags = (event: SignedEvent | undefined, name: string) => event?.tags.filter((t) => t[0] === name) ?? []
const tag = (event: SignedEvent | undefined, name: string) => tags(event, name)[0]?.[1]

let seq = 0
const event = (kind: number, eventTags: string[][], content = '', pubkey = SELF): SignedEvent =>
  ({ id: createHash('sha256').update(`${seq++}`).digest('hex'), pubkey, created_at: 1_760_000_000 + seq, kind, tags: eventTags, content, sig: '' }) as SignedEvent

const WORKSPACE = [
  event(13534, [['member', SELF], ['member', QA2]], '', RELAY_KEY),
  event(39000, [['d', HQ], ['name', 'HQ']], '', RELAY_KEY),
  event(30890, [['d', HQ], ['a', LAUNCH]], '', RELAY_KEY),
  event(30840, [['d', 't1'], ['title', 'Launch'], ['h', HQ]]),
  event(39000, [['d', OTHER], ['name', 'Other']], '', RELAY_KEY),
  event(30890, [['d', OTHER], ['a', ELSEWHERE]], '', RELAY_KEY),
  event(30840, [['d', 't2'], ['title', 'Elsewhere'], ['h', OTHER]]),
  // A Ship project's conversation: a 39000 with no listing of its own, so not at the top of Peek's tree.
  event(39000, [['d', PROJECT_TALK], ['name', 'Project talk'], ['t', 'forum']], '', RELAY_KEY),
]

/** A relay over the workspace, recording what is published; `refuse` answers a publish as buzz would. */
function relay(refuse?: string, events: SignedEvent[] = WORKSPACE) {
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
  const context = {
    relayUrl: 'wss://estiva.example',
    relay: {
      queryAll: withListRead(() => events, nip01),
      queryTimes: timesRead(() => events),
      publish: async (e: SignedEvent) => (published.push(e), refuse ? { ok: false, reason: refuse } : { ok: true, eventId: e.id }),
    },
    signer: { pubkey: SELF, sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e)).digest('hex'), sig: '' }) },
  } as unknown as AgentContext
  return { context, published }
}

async function run(name: string, context: AgentContext, positional: string[], flags: Record<string, string> = {}): Promise<string> {
  const command = peekApp.commands.find((c) => c.name === name)
  if (!command) return `no command ${name}`
  return command.run(context, { positional, flags } as never).then(() => '', (error: Error) => error.message)
}

// add-member: one kind:9000 naming the team and the person, signed by this key.
{
  const { context, published } = relay()
  const refusal = await run('add-member', context, ['HQ', QA2])
  const [add] = published
  check('add-member publishes', refusal === '' && published.length === 1, refusal)
  check('add-member is a 9000 in the team, naming the person, signed by the agent', add?.kind === 9000 && tag(add, 'h') === HQ && tag(add, 'p') === QA2 && add.pubkey === SELF)
  check('add-member gives the person no role of its own', (tags(add, 'p')[0]?.length ?? 0) === 2)
}
{
  const { context, published } = relay()
  const refusal = await run('add-member', context, ['HQ', OUTSIDER])
  check('add-member refuses someone outside the workspace, publishing nothing', published.length === 0 && /not a member of this workspace/.test(refusal), refusal)
}

// rename-team: one kind:9002 carrying the new name, nothing else.
{
  const { context, published } = relay()
  const refusal = await run('rename-team', context, ['HQ'], { name: 'Headquarters' })
  const [rename] = published
  check('rename-team publishes one event', refusal === '' && published.length === 1, refusal)
  check('rename-team is a 9002 in the team carrying the name', rename?.kind === 9002 && tag(rename, 'h') === HQ && tag(rename, 'name') === 'Headquarters')
  check('rename-team changes no other field', rename?.tags.every((t) => ['h', 'name'].includes(t[0])) === true, JSON.stringify(rename?.tags))
}
{
  const { context, published } = relay()
  const refusal = await run('rename-team', context, ['HQ'])
  check('rename-team without --name publishes nothing', published.length === 0 && /--name/.test(refusal), refusal)
}

// mark-space / unmark-space: one kind:1852 add naming the topic, with the space role or without it.
{
  const { context, published } = relay()
  const refusal = await run('mark-space', context, ['HQ', 'Launch'])
  const [mark] = published
  const entry = tags(mark, 'a').find((t) => t[1] === LAUNCH)
  check('mark-space publishes', refusal === '' && published.length === 1, refusal)
  check('mark-space is a 1852 add in the team naming the topic as a space', mark?.kind === 1852 && tag(mark, 'h') === HQ && tag(mark, 'op') === 'add' && entry?.[3] === 'space', JSON.stringify(mark?.tags))
}
{
  const { context, published } = relay()
  await run('unmark-space', context, ['HQ', 'Launch'])
  const [unmark] = published
  const entry = tags(unmark, 'a').find((t) => t[1] === LAUNCH)
  check('unmark-space is a 1852 add naming the topic with no role', unmark?.kind === 1852 && tag(unmark, 'op') === 'add' && entry !== undefined && entry[3] !== 'space', JSON.stringify(unmark?.tags))
}
{
  const { context, published } = relay()
  const refusal = await run('mark-space', context, ['HQ', 'Elsewhere'])
  check('mark-space refuses a topic another team lists, publishing nothing', published.length === 0 && /^No topic matches "Elsewhere"/.test(refusal), refusal)
}

// A topic a team nested inside this one lists is not this team's to mark.
{
  const nested = WORKSPACE.map((e) =>
    e.kind === 30890 && tag(e, 'd') === HQ ? { ...e, tags: [...e.tags, ['a', `39000:${RELAY_KEY}:${OTHER}`]] } : e,
  )
  const { context, published } = relay(undefined, nested)
  const refusal = await run('mark-space', context, ['HQ', 'Elsewhere'])
  check('mark-space refuses a topic only a nested team lists, publishing nothing', published.length === 0 && /^No topic matches "Elsewhere"/.test(refusal), refusal)
}

// A team is found by its whole name only, at the top of Peek's tree; beyond it, by its exact id.
{
  const { context, published } = relay()
  const refusal = await run('add-member', context, ['Oth', QA2])
  check('add-member never adds to a team whose name only holds the words', published.length === 0 && /^No team is named "Oth"; teams whose name holds it: Other/.test(refusal), refusal)
}
{
  const { context, published } = relay()
  const refusal = await run('add-member', context, ['hq', QA2])
  check("a team's whole name matches in any case", refusal === '' && tag(published[0], 'h') === HQ, refusal)
}
{
  const { context, published } = relay()
  const refusal = await run('rename-team', context, ['Project talk'], { name: 'X' })
  check("rename-team never lands on a project's conversation by name", published.length === 0 && /^No team is named "Project talk"\. /.test(refusal), refusal)
}
{
  const { context, published } = relay()
  const refusal = await run('rename-team', context, [PROJECT_TALK], { name: 'X' })
  check('rename-team finds a team beyond the tree by its exact id', refusal === '' && tag(published[0], 'h') === PROJECT_TALK, refusal)
}

// Where the person the agent works for is not in the team, the relay refuses; the line says so.
for (const [name, positional, flags] of [
  ['add-member', ['HQ', QA2], {}],
  ['rename-team', ['HQ'], { name: 'Headquarters' }],
  ['mark-space', ['HQ', 'Launch'], {}],
] as const) {
  const { context } = relay("restricted: not-member: only the team's members mark or unmark its spaces")
  const refusal = await run(name, context, [...positional], { ...flags })
  check(`${name} refused not-member says the person the agent works for is not in the team`, /the person this agent works for is not in HQ/.test(refusal) && !refusal.includes('\n'), refusal)
}
{
  const { context } = relay('restricted: not-owner: only owners and admins rename a team')
  const refusal = await run('rename-team', context, ['HQ'], { name: 'Headquarters' })
  check("any other refusal is said in the relay's words", /The relay refused renaming HQ: restricted: not-owner/.test(refusal), refusal)
}
// A roster someone other than the team's signer wrote says nothing about who is in it.
{
  const forged = event(39002, [['d', HQ], ['p', QA2]], '', OUTSIDER)
  const { context } = relay('invalid: only members can add people in this channel', [...WORKSPACE, event(39002, [['d', HQ], ['p', MIKY]], '', RELAY_KEY), forged])
  ;(context as { owner?: () => string }).owner = () => MIKY
  const refusal = await run('add-member', context, ['HQ', QA2])
  check("a roster another key signed does not make the line say the person is out", !/the person this agent works for/.test(refusal), refusal)
}

// The relay words add and rename refusals its own way; the roster says whether the person is out.
for (const [label, roster, out] of [
  ['the person is not on the roster', [['d', HQ], ['p', QA2]], true],
  ['the person is on the roster', [['d', HQ], ['p', MIKY]], false],
] as const) {
  const { context } = relay('invalid: only members can add people in this channel', [...WORKSPACE, event(39002, roster.map((t) => [...t]), '', RELAY_KEY)])
  ;(context as { owner?: () => string }).owner = () => MIKY
  const refusal = await run('add-member', context, ['HQ', QA2])
  check(`a refusal in the relay's own words, when ${label}, ${out ? 'says' : 'does not say'} the person is not in the team`, /the person this agent works for is not in HQ/.test(refusal) === out && /only members can add people/.test(refusal), refusal)
}
{
  const { context } = relay('restricted: agent-not-member: an agent is never listed in a team')
  const refusal = await run('add-member', context, ['HQ', QA2])
  check('a refusal that only mentions not-member is not said as the person being out', !/the person this agent works for/.test(refusal) && /agent-not-member/.test(refusal), refusal)
}

if (failures) {
  console.log(`\n${failures} failed`)
  process.exit(1)
}
console.log('\nall passed')
