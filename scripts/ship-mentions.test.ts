/**
 * Ship's descriptions as the agent reads and writes them (WBD-9): `show` lists
 * how each link draws, and a description that names somebody anew adds them,
 * as anyone's edit in Ship does (SPEC §11.8).
 *
 * Offline, over an in-memory relay holding the conformance fixture (production
 * events) and the manifest Ship published, keeping what is published so `show`
 * reads a write back as the next command would.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, encodeNpub, type SignedEvent } from '@estiva-app/protocol'
import { schnorr } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import type { AgentContext } from '../lib/agent/cli'
import { withListRead } from './list-read'
import { shipApp } from '../lib/agent/apps/ship'
import { askedToMention } from '../lib/agent/mentions'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const QA2 = 'c'.repeat(64)
const QA2_NPUB = encodeNpub(QA2)
const tag = (event: SignedEvent | undefined, name: string) => event?.tags.find((t) => t[0] === name)?.[1]
const tags = (event: SignedEvent | undefined, name: string) => event?.tags.filter((t) => t[0] === name).map((t) => t[1]) ?? []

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
  let seq = 0
  const context = {
    relayUrl: 'https://estiva.example',
    // `query` is the one-page read `show`'s search asks; this relay ignores `search`, so a full page sends it to the whole read.
    relay: { queryAll, query: queryAll, publish: async (e: SignedEvent) => (published.push(e), events.push(e), { ok: true, eventId: e.id }) },
    signer: { pubkey: SELF, sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e) + seq++).digest('hex'), sig: '' }) },
  } as unknown as AgentContext
  return { context, published }
}

const run = (name: string, context: AgentContext, positional: string[], flags: Record<string, string>) =>
  shipApp.commands.find((command) => command.name === name)!.run(context, { positional, flags } as never) as Promise<Record<string, any>>
const refusal = (promise: Promise<unknown>) => promise.then(() => '', (error: Error) => error.message)
/** The text's version as `show` prints it, which `edit-issue --description` takes back. */
const versionOf = async (context: AgentContext) => (await run('show', context, [ISSUE], {})).version as string

const fixture = JSON.parse(readFileSync(join(here, '..', 'conformance', 'fold-fixture.json'), 'utf8')) as { events: SignedEvent[] }
const manifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const addressOf = (e: SignedEvent) => `${e.kind}:${e.pubkey}:${tag(e, 'd')}`
const [issue, other] = fixture.events.filter((e) => e.kind === 30851)
const ISSUE = addressOf(issue)
const workspace = () => relay([...structuredClone(fixture.events), manifest.event])
/** The membership change that adds `person` to `file`, as Ship's Add button writes it (§11.8). */
const addOf = (published: SignedEvent[], person: string) =>
  published.find((e) => e.kind === 1851 && tag(e, 'field') === `member:${person}` && tag(e, 'value') === 'true')

console.log('— A mention in a description adds the person —')
{
  const { context, published } = workspace()
  const out = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${QA2_NPUB} about it.`, mention: QA2_NPUB })
  const save = published.find((e) => tag(e, 'field') === 'description')
  const add = addOf(published, QA2)
  check(
    'ship edit-issue naming QA-2 anew writes the description, then the Add for QA-2 in the issue’s Folder',
    published.length === 2 && published[0] === save && tag(add, 'a') === ISSUE && tag(add, 'h') === tag(issue, 'h') && tag(add, 'p') === QA2,
    JSON.stringify(published.map((e) => e.tags.slice(0, 3))),
  )
  check('…the description change tags nobody it names', !tags(save, 'p').includes(QA2), JSON.stringify(save?.tags))
  check('…and says who was added', out.mentioned?.[0]?.added === `nostr:${QA2_NPUB}`, JSON.stringify(out.mentioned))

  published.length = 0
  await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${QA2_NPUB} about it, please.` })
  check('a second edit that keeps the mention writes no Add', published.length === 1 && !addOf(published, QA2), `${published.length} published`)

  published.length = 0
  const again = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${QA2_NPUB} about it, thanks.`, mention: QA2_NPUB })
  check(
    '--mention for somebody the text already named adds nobody, and says so rather than reporting them told',
    published.length === 1 && !addOf(published, QA2) && again.mentioned === undefined && /already mentioned/.test(again.notAdded ?? ''),
    JSON.stringify({ mentioned: again.mentioned, notAdded: again.notAdded }),
  )
}
{
  // The relay refuses the move after the description landed: the Add must already be out.
  const { context, published } = workspace()
  const publish = context.relay.publish
  context.relay.publish = (async (e: SignedEvent) => (tag(e, 'field') === 'project' ? { ok: false, reason: 'refused for the test' } : publish(e))) as typeof publish
  const project = fixture.events.find((e) => e.kind === 30850 && addressOf(e) !== tag(issue, 'a'))!
  const refused = await refusal(run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${QA2_NPUB}.`, mention: QA2_NPUB, project: addressOf(project) }))
  check(
    'a later field the relay refuses leaves the description and its Add both standing',
    /refused project/.test(refused) && Boolean(addOf(published, QA2)),
    `${refused} — ${published.map((e) => tag(e, 'field')).join(', ')}`,
  )
}
{
  const { context, published } = workspace()
  const refused = await refusal(run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${QA2_NPUB}.` }))
  check('a mention --mention does not name is refused with nothing published', published.length === 0 && /--mention does not/.test(refused), refused || `${published.length} published`)
  const alone = await refusal(run('edit-issue', context, [ISSUE], { title: 'Renamed', mention: QA2_NPUB }))
  check('--mention without --description is refused', published.length === 0 && /goes with --description/.test(alone), alone || `${published.length} published`)
}
{
  const { context, published } = workspace()
  const project = fixture.events.find((e) => e.kind === 30850)!
  const out = await run('create-issue', context, [], { project: addressOf(project), title: 'Mentioning', description: `For nostr:${QA2_NPUB}.`, mention: QA2_NPUB })
  const add = addOf(published, QA2)
  check('ship create-issue whose description names QA-2 adds QA-2 to the new issue', tag(add, 'a') === out.created?.addr && tag(add, 'p') === QA2, JSON.stringify(published.map((e) => e.kind)))
}

console.log('\n— Naming a person’s agent adds its person (CLAU-7) —')
{
  // A real owner key, so the NIP-OA tag on the agent's profile verifies as Estiva ID's does.
  const ownerSecret = new Uint8Array(32).fill(7)
  const OWNER = bytesToHex(schnorr.getPublicKey(ownerSecret))
  const AGENT = 'd'.repeat(64)
  const LONE_BOT = 'e'.repeat(64)
  const auth = bytesToHex(schnorr.sign(sha256(utf8ToBytes(`nostr:agent-auth:${AGENT}:`)), ownerSecret))
  const profile = (pubkey: string, tags: string[][]) =>
    ({ kind: 0, pubkey, created_at: 1_700_000_000, tags, content: JSON.stringify({ name: 'Claude', bot: true }), id: pubkey.slice(0, 63) + '0', sig: '' }) as SignedEvent
  const withAgents = () => {
    const made = workspace()
    made.context.relay.publish({ ...profile(AGENT, [['auth', OWNER, '', auth]]) } as SignedEvent)
    made.context.relay.publish({ ...profile(LONE_BOT, []) } as SignedEvent)
    made.published.length = 0
    return made
  }
  const npub = (key: string) => encodeNpub(key)

  {
    const { context, published } = withAgents()
    const out = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(AGENT)} about it.`, mention: npub(AGENT) })
    check(
      'edit-issue naming QA-2’s agent anew adds the agent’s person, and never the agent',
      Boolean(addOf(published, OWNER)) && !addOf(published, AGENT) && published.length === 2,
      JSON.stringify(published.map((e) => e.tags.find((t) => t[0] === 'field'))),
    )
    check('…and says whom the agent stood for', out.mentioned?.[0]?.added === `nostr:${npub(OWNER)}` && /agent of/.test(out.agents?.[0] ?? ''), JSON.stringify({ mentioned: out.mentioned, agents: out.agents }))
  }
  {
    // As on production since CLAU-4: the relay's member list holds the people, and no agent.
    const { context, published } = withAgents()
    context.relay.publish({ kind: 13534, pubkey: 'f'.repeat(64), created_at: 1_700_000_000, tags: [['member', OWNER, 'member'], ['member', context.signer.pubkey, 'member']], content: '', id: '1'.repeat(64), sig: '' } as SignedEvent)
    published.length = 0
    const out = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(AGENT)} about it.`, mention: npub(AGENT) })
      .catch((error: Error) => ({ refused: error.message, mentioned: undefined }))
    check(
      'a person’s agent left off the member list is named as its person, a member: the save lands and adds its person',
      Boolean(addOf(published, OWNER)) && !addOf(published, AGENT) && out.mentioned?.[0]?.added === `nostr:${npub(OWNER)}`,
      JSON.stringify({ fields: published.map((e) => e.tags.find((t) => t[0] === 'field')), out }),
    )
    const refused = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(LONE_BOT)}.`, mention: npub(LONE_BOT) })
      .then(() => '')
      .catch((error: Error) => error.message)
    check('…while an agent nobody owns, off the list, is still not a member', /not a member/.test(refused), refused)
    // A message's --mention (peek say/reply), an assignee and a decider read the list as it is: no file's Add stands in.
    const asMessage = await askedToMention(context, npub(AGENT)).then(() => '', (error: Error) => error.message)
    check('…and a message or an assignee naming that agent is still refused', /not a member/.test(asMessage), asMessage)
  }
  {
    // The agent's person is off the member list too: naming the agent would add an outsider.
    const { context, published } = withAgents()
    context.relay.publish({ kind: 13534, pubkey: 'f'.repeat(64), created_at: 1_700_000_000, tags: [['member', context.signer.pubkey, 'member']], content: '', id: '2'.repeat(64), sig: '' } as SignedEvent)
    published.length = 0
    const refused = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(AGENT)}.`, mention: npub(AGENT) })
      .then(() => '')
      .catch((error: Error) => error.message)
    check('an agent whose person is not a member is not a member either, and nothing is published', /not a member/.test(refused) && published.length === 0, refused)
  }
  {
    const { context, published } = withAgents()
    await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(OWNER)}.`, mention: npub(OWNER) })
    published.length = 0
    const out = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(AGENT)}.`, mention: npub(AGENT) })
    check(
      'swapping a person’s name for their agent’s adds nobody, so a person who left stays out',
      published.length === 1 && !addOf(published, OWNER) && !addOf(published, AGENT) && /already named/.test(out.agents?.[0] ?? ''),
      JSON.stringify({ published: published.length, agents: out.agents }),
    )
  }
  {
    const { context, published } = withAgents()
    await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(AGENT)}.`, mention: npub(AGENT) })
    published.length = 0
    const out = await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(OWNER)}.`, mention: npub(OWNER) })
    check(
      'swapping an agent’s name for its person’s adds nobody, and says the person was already named',
      published.length === 1 && !addOf(published, OWNER) && /already mentioned/.test(out.notAdded ?? '') && out.notAdded?.includes(npub(OWNER)),
      JSON.stringify({ published: published.length, notAdded: out.notAdded }),
    )
  }
  {
    const { context, published } = withAgents()
    await run('edit-issue', context, [ISSUE], { version: await versionOf(context), description: `Ask nostr:${npub(LONE_BOT)}.`, mention: npub(LONE_BOT) })
    check('naming an agent nobody owns adds nobody', published.length === 1 && !addOf(published, LONE_BOT), `${published.length} published`)
  }
}

console.log('\n— How each link draws —')
{
  const { context } = workspace()
  const naddr = `nostr:${addrToNaddr(addressOf(other))}`
  const reference = (embed?: string) => ({ type: 'text', text: naddr, marks: [{ type: 'reference', attrs: { uri: naddr, ...(embed ? { embed } : {}) } }] })
  const doc = {
    type: 'doc',
    content: [
      { type: 'paragraph', id: 'p1', content: [{ type: 'text', text: 'Blocked by ' }, reference(), { type: 'text', text: '.' }] },
      { type: 'paragraph', id: 'p2', content: [reference()] },
      { type: 'paragraph', id: 'p3', content: [reference('detailed')] },
    ],
  }
  await context.relay.publish({
    id: 'f'.repeat(64), pubkey: issue.pubkey, created_at: 1_900_000_000, kind: 1851, content: '', sig: '',
    tags: [['a', ISSUE], ['field', 'description'], ['value', JSON.stringify(doc)], ['content-format', 'estiva-blocks-1'], ['h', tag(issue, 'h')!], ['ts', '1900000000000']],
  } as SignedEvent)
  const out = await run('show', context, [ISSUE], {})
  const drawn = (out.links ?? []).map((link: Record<string, string>) => `${link.draws}:${link.to === addressOf(other) ? 'other' : link.to}`)
  check('ship show lists a chip in a sentence, a row alone and a card chosen', JSON.stringify(drawn) === JSON.stringify(['chip:other', 'row:other', 'card:other']), JSON.stringify(drawn))
  check('…each titled from the workspace', out.links?.every((link: Record<string, string>) => link.title === tag(other, 'title')), JSON.stringify(out.links?.[0]))
}

console.log(failures ? `\n${failures} failed.` : '\nAll Ship description checks passed.')
process.exit(failures ? 1 : 0)
