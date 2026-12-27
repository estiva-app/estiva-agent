/**
 * A Leaf document through the agent (c1ba8058): `file create`, `show`,
 * `describe` and `comment`, asserted on the events that would reach the relay
 * and on what `show` reads back.
 *
 * Offline, over an in-memory relay that keeps what is published, so a write is
 * read back the way the next command would read it. Leaf's side runs on the
 * manifest Leaf published (`conformance/leaf-manifest.json`); nothing here
 * names Leaf to the code under test.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, blockRunTag, calloutTone, encodeNevent, encodeNpub, listItemChecked, parseBlockDocument, type Block, type SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { staleRefusal, withListRead } from './list-read'
import { fileApp } from '../lib/agent/apps/file'
import { descriptionText, describe as describeText } from '../lib/agent/descriptions'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const RELAY_KEY = 'b'.repeat(64)
const QA2 = 'c'.repeat(64)
// A UUID v4, as every Folder id is: a membership change refuses any other (§11.8).
const FOLDER = '11111111-2222-4333-8444-555555555555'
const BARE = '99999999-2222-3333-4444-555555555555'
const tag = (event: SignedEvent | undefined, name: string) => event?.tags.find((t) => t[0] === name)?.[1]
const tags = (event: SignedEvent | undefined, name: string) => event?.tags.filter((t) => t[0] === name).map((t) => t[1]) ?? []

let seq = 0
const event = (kind: number, tagList: string[][], content = '', pubkey = SELF, created_at = 1_760_000_000 + seq): SignedEvent =>
  ({ id: createHash('sha256').update(`${seq++}`).digest('hex'), pubkey, created_at, kind, tags: tagList, content, sig: '' }) as SignedEvent

/** A relay answering NIP-01 filters over `events`, keeping and recording what is published. */
function relay(events: SignedEvent[], allowedKinds?: number[]) {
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
      const hits = withAddedApps(events, SELF, QA2).filter((e) => matches(e, filter)).sort((a, b) => b.created_at - a.created_at)
      for (const e of typeof filter.limit === 'number' ? hits.slice(0, filter.limit) : hits) found.set(e.id, e)
    }
    return [...found.values()]
  }
  const queryAll = withListRead(() => events, nip01)
  const context = {
    relayUrl: 'https://estiva.example',
    allowedKinds,
    relay: { queryAll, publish: async (e: SignedEvent) => staleRefusal(events, e) ?? (published.push(e), events.push(e), { ok: true, eventId: e.id }) },
    signer: { pubkey: SELF, sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e) + seq++).digest('hex'), sig: '' }) },
  } as unknown as AgentContext
  return { context, published, events }
}

const run = (name: string, context: AgentContext, positional: string[], flags: Record<string, string>) =>
  fileApp.commands.find((command) => command.name === name)!.run(context, { positional, flags } as never) as Promise<Record<string, any>>
const refusal = (promise: Promise<unknown>) => promise.then(() => '', (error: Error) => error.message)

const leafManifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'leaf-manifest.json'), 'utf8')).event as SignedEvent

/** A Folder with state (QA's shape) and a group without any, with Leaf's manifest published. */
function workspace(extra: SignedEvent[] = [], allowedKinds?: number[]) {
  return relay(
    [
      leafManifest,
      event(39000, [['d', FOLDER], ['name', 'QA']], '', RELAY_KEY),
      event(30890, [['d', FOLDER]], '', RELAY_KEY),
      event(39000, [['d', BARE], ['name', 'Chatter']], '', RELAY_KEY),
      ...extra,
    ],
    allowedKinds,
  )
}

const TEXT = [
  '# Shaping: the agent in Leaf',
  'Why we are doing this.',
  '## Questions',
  '- [ ] Who opens the page?',
  '> [!IMPORTANT]\n> Miky decides the grant.',
  '| Option | Cost |\n| --- | --- |\n| Grant | one row |',
].join('\n\n')

/** What each block is as a person sees it: a checklist item is a list item with `checked`, a callout a quote with a tone (§13.3). */
const typesOf = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) => [
    listItemChecked(block) !== undefined ? 'checklist item' : calloutTone(block) ? 'callout' : block.type,
    ...typesOf(((block as { content?: Block[] }).content ?? []).filter((child) => typeof child === 'object' && 'type' in child && 'id' in child)),
  ])

console.log('— Creating a document —')
let created: { address: string; events: SignedEvent[] } | undefined
{
  const { context, published, events } = workspace()
  const out = await run('create', context, [], { folder: 'QA', type: 'document', title: 'Shaping: the agent in Leaf', summary: 'Where we shape it.', description: TEXT })
  const [root, listing, text] = published
  check(
    'file create --type document writes the type Leaf’s manifest names, titled, in the Folder, its summary seeded',
    root?.kind === 30842 && tag(root, 'title') === 'Shaping: the agent in Leaf' && tag(root, 'h') === FOLDER && tag(root, 'summary') === 'Where we shape it.',
    JSON.stringify(root?.tags),
  )
  const address = `30842:${SELF}:${tag(root, 'd')}`
  check('…its text a change that follows its first record (§6.1, §6.2)', tag(text, 'prev') === root?.id, `${tag(text, 'prev')} vs ${root?.id}`)
  check('…then lists it in the Folder', listing?.kind === 1852 && tag(listing, 'h') === FOLDER && tags(listing, 'o').includes(address.split(':')[2]), JSON.stringify(listing?.tags))
  const value = tag(text, 'value') ?? ''
  let types: string[] = []
  try {
    types = typesOf(parseBlockDocument(value).content)
  } catch {}
  check(
    '…then writes its text as a block document, with heading, checklist, callout and table as blocks',
    text?.kind === 1851 && tag(text, 'field') === 'description' && tag(text, 'content-format') === 'estiva-blocks-1' && tag(text, 'a') === address &&
      tag(text, 'h') === FOLDER && ['heading', 'checklist item', 'callout', 'table'].every((type) => types.includes(type)),
    JSON.stringify(types),
  )
  check('and publishes nothing else, and answers with the address', published.length === 3 && out.created?.address === address, JSON.stringify(out.created))
  created = { address, events: [...events] }
}
{
  const { context, published } = workspace()
  const refused = await refusal(run('create', context, [], { folder: 'Chatter', type: 'document', title: 'Nowhere' }))
  check('a group with no Folder state is refused with nothing published', published.length === 0 && /Nothing was published/.test(refused), refused || `${published.length} published`)
}
{
  const { context, published } = workspace()
  const refused = await refusal(run('create', context, [], { folder: 'QA', type: 'spreadsheet', title: 'Sums' }))
  check('a type no app declares is refused, naming the types that can be started', published.length === 0 && /document/.test(refused), refused || `${published.length} published`)
}
{
  const { context, published } = workspace([], [1851, 1852, 1111])
  const refused = await refusal(run('create', context, [], { folder: 'QA', type: 'document', title: 'Not allowed' }))
  check('a credential that may not sign the new file’s kind is refused before anything is published', published.length === 0 && /may not sign kind 30842/.test(refused), refused || `${published.length} published`)
}

console.log('\n— Reading it, with a comment on one block —')
const fixture = () => {
  // QA-2's comment on the paragraph under the title (block B), and the agent's earlier read.
  const doc = parseBlockDocument(tag(created!.events.find((e) => e.kind === 1851 && tag(e, 'field') === 'description'), 'value')!)
  const [title, why, questions] = doc.content
  const comment = event(
    1111,
    [['A', created!.address], ['K', '30842'], ['P', SELF], ['a', created!.address], ['k', '30842'], ['p', SELF], ['h', FOLDER], blockRunTag([why.id]), ['quote', 'doing this']],
    'Why is the agent opening it?',
    QA2,
    1_900_000_000,
  )
  const profile = event(0, [], JSON.stringify({ name: 'QA-2' }), QA2)
  return { ...relay([...created!.events, comment, profile]), comment, title, why, questions }
}
{
  const { context, why } = fixture()
  const out = await run('show', context, [created!.address], {})
  check('file show prints the text one chunk per block, as describe takes it back', out.text === TEXT, JSON.stringify(out.text))
  const [thread] = out.comments ?? []
  check(
    '…and each comment with the block it is on, by id and words, and who wrote it',
    out.comments?.length === 1 && thread.on === 'blocks' && thread.blocks?.[0]?.id === why.id && thread.blocks?.[0]?.text === 'Why we are doing this.' &&
      thread.messages?.[0]?.by === 'QA-2',
    JSON.stringify(out.comments),
  )
  const saved = created!.events.find((e) => e.kind === 1851 && tag(e, 'field') === 'description')
  check('…and a version to pass back to describe: the save the text is, by its id', out.version === saved?.id, `${out.version} vs ${saved?.id}`)
  check('…and the words the comment quotes', thread?.quote === 'doing this', JSON.stringify(thread))
  // LIN-6: the link Copy link gives in Leaf, never the `/f/` the old manifest's `web` still names.
  const d = created!.address.split(':')[2]
  check('…and its short link on Leaf, as Copy link gives it', out.url === `https://leaf.estiva.app/document/shaping-the-agent-in-leaf-${d}`, out.url)
}
{
  // LIN-6: a type its app declares no address word for gets the `/o/` link every app answers.
  const unworded = { ...leafManifest, id: 'f'.repeat(64), tags: leafManifest.tags.filter((t) => t[0] !== 'urls') }
  const { context } = relay([unworded, ...created!.events.filter((e) => e !== leafManifest)])
  const out = await run('show', context, [created!.address], {})
  check('a file whose type has no short link prints /o/<naddr> on its app', out.url === `https://leaf.estiva.app/o/${addrToNaddr(created!.address)}`, out.url)
}
{
  // A Leaf link as Miky pastes one: host and type from the manifests' `urls` (§7.7), the block anchor ignored.
  const { context } = fixture()
  const d = created!.address.split(':')[2]
  const out = await run('show', context, [`https://leaf.estiva.app/document/shaping-the-agent-${d}#block-abc`], {}).catch((error: Error) => ({ error: error.message }) as Record<string, any>)
  check('file show opens a file by its Leaf link, and names its Folder', out.address === created!.address && out.folder === 'QA', out.error ?? `${out.address} ${out.folder}`)
  const elsewhere = await refusal(run('show', context, [`https://example.com/document/shaping-${d}`], {}))
  check('…but not by a link on a host no app declares', elsewhere.includes('not a link to a file'), elsewhere)
}
{
  // PRO-25: the workspace removed Leaf. Its manifest is still stored, and its links open nothing (SPEC §2.1).
  const { context, published } = fixture()
  const ask = context.relay.queryAll.bind(context.relay)
  ;(context.relay as { queryAll: unknown }).queryAll = async (filters: never) =>
    (await ask(filters)).map((e) => (e.kind === 13534 ? { ...e, tags: e.tags.filter((t) => t[1] !== leafManifest.pubkey) } : e))
  const d = created!.address.split(':')[2]
  const removed = await refusal(run('show', context, [`https://leaf.estiva.app/document/shaping-the-agent-${d}`], {}))
  check('…nor by the link of an app the workspace removed, though its manifest is still stored', removed.includes('not a link to a file'), removed)
  // Its address still opens it, plainly (fb6e45f8): the file stays when its app goes.
  const before = published.length
  const plain = await run('show', context, [created!.address], {}).catch((error: Error) => ({ error: error.message }) as Record<string, any>)
  check(
    'a removed app’s file still shows by its address: its title, its type, and that no app here opens it',
    plain.title === 'Shaping: the agent in Leaf' && plain.type === 'document' && /^No app here opens this file/.test(plain.note ?? ''),
    plain.error ?? JSON.stringify([plain.title, plain.type, plain.note]),
  )
  const unsummed = await refusal(run('summarize', context, [created!.address], { summary: 'New words' }))
  check('…no field of it can be changed: nothing is published', published.length === before && /No app here opens/.test(unsummed), unsummed || `${published.length - before} published`)
  const said = await refusal(run('comment', context, [created!.address], { body: 'Still here?' }))
  check('…and it can be commented on', published.length === before + 1 && published.at(-1)?.kind === 1111, said || `${published.length - before} published`)
}
{
  // A type no app ever described (fb6e45f8): only its `k` says so, for every named type is one kind.
  const { context, published, events } = fixture()
  const d = '5a1e0c2b-9a41-4c0e-8d7f-3b2a1c0d9e8f'
  events.push(event(30852, [['d', d], ['k', 'acme.invoice'], ['h', FOLDER], ['set', 'title', 'Invoice 42']]))
  const invoice = `30852:${SELF}:${d}`
  const before = published.length
  const shown = await run('show', context, [invoice], {}).catch((error: Error) => ({ error: error.message }) as Record<string, any>)
  check('a file of a type no app describes shows its title and type', shown.title === 'Invoice 42' && shown.type === 'invoice', shown.error ?? JSON.stringify([shown.title, shown.type]))
  const unsummed = await refusal(run('summarize', context, [invoice], { summary: 'New words' }))
  check('…a change of it is refused because no app here opens it', published.length === before && /No app here opens/.test(unsummed), unsummed || `${published.length - before} published`)
  const said = await refusal(run('comment', context, [invoice], { body: 'Paid?' }))
  check('…and it can be commented on', published.length === before + 1 && published.at(-1)?.kind === 1111, said || `${published.length - before} published`)
}
{
  // A type an added app opens by its name (ANE-1): what Claude may change is what that app says for that type.
  const { context, published, events } = fixture()
  const say = (id: string, type: string, emits: Record<string, unknown>) => ({ id, label: id, description: `${id} on a ${type}, for anybody in its team.`, effect: 'writes', appliesTo: type, emits, input: { type: 'string' } })
  const crm = {
    name: 'CRM',
    records: { changeKind: 1851, targetTag: 'a', fieldTag: 'field', valueTag: 'value', order: ['ts', 'created_at', 'id'] },
    projections: { 'acme.customer': { widget: 'card', noun: 'customer', slots: { title: { fold: 'title' } } }, 'acme.deal': { widget: 'card', noun: 'deal', slots: { title: { fold: 'title' } } } },
    actions: [say('remark', 'acme.customer', { kind: 1111, scope: 'address' }), say('summarize-customer', 'acme.customer', { kind: 1851, field: 'summary' }), { ...say('describe-customer', 'acme.customer', { kind: 1851, field: 'description' }), input: { type: 'string', format: 'estiva-blocks-1' } }, say('archive-customer', 'acme.customer', { kind: 1851, field: 'archived' })],
  }
  const app = '9'.repeat(64)
  events.push(event(31990, [['d', 'crm'], ['k', 'acme.customer'], ['k', 'acme.deal']], JSON.stringify(crm), app))
  const [customer, deal, signal, artifact] = ['acme.customer', 'acme.deal', 'osnova.highlight', 'osnova.artifact'].map((type, n) => {
    const d = `6b1e0c2b-9a41-4c0e-8d7f-3b2a1c0d9e8${n}`
    events.push(event(30852, [['d', d], ['k', type], ['h', FOLDER], ['set', 'title', 'Northwind']]))
    return `30852:${SELF}:${d}`
  })
  const before = published.length
  const said = await refusal(run('summarize', context, [customer], { summary: 'Buys every spring' }))
  const sent = published.at(-1)
  check(
    'a file of a type an added app opens takes the change that app declares for the type, saying which type it is',
    published.length === before + 1 && sent?.kind === 1851 && sent.tags.some((t) => t[0] === 'K' && t[1] === 'acme.customer') && sent.tags.some((t) => t[0] === 'field' && t[1] === 'summary') && sent.tags.some((t) => t[0] === 'value' && t[1] === 'Buys every spring') && sent.tags.some((t) => t[0] === 'a' && t[1] === customer),
    said || JSON.stringify(sent?.tags),
  )
  const refused = await refusal(run('summarize', context, [deal], { summary: 'Signed in May' }))
  check('…and another type of the same app does not take it', published.length === before + 1 && /declares no action for that/.test(refused), refused)
  const asked = await refusal(run('comment', context, [deal], { body: 'Signed?' }))
  const onDeal = published.at(-1)
  check(
    '…but it takes a comment, though its app declares none for it',
    published.length === before + 2 && onDeal?.kind === 1111 && onDeal.content === 'Signed?' && onDeal.tags.some((t) => t[0] === 'A' && t[1] === deal) && onDeal.tags.some((t) => t[0] === 'h' && t[1] === FOLDER),
    asked || JSON.stringify(onDeal?.tags),
  )
  const noted = await refusal(run('comment', context, [signal], { body: 'Agreed' }))
  const comment = published.at(-1)
  const names = (tag: string, value: string) => !!comment?.tags.some((t) => t[0] === tag && t[1] === value)
  check(
    'a signal can be commented on, in its own team',
    published.length === before + 3 && comment?.kind === 1111 && comment.content === 'Agreed' && comment.pubkey === SELF && names('A', signal) && names('h', FOLDER),
    noted || JSON.stringify(comment?.tags),
  )
  const shown = await refusal(run('comment', context, [artifact], { body: 'Nice' }))
  check('…and so can an Artifact', published.length === before + 4 && published.at(-1)?.kind === 1111 && !!published.at(-1)?.tags.some((t) => t[0] === 'A' && t[1] === artifact), shown)
  const told = await refusal(run('comment', context, [customer], { body: `nostr:${encodeNpub(QA2)} have a look`, mention: encodeNpub(QA2) }))
  check(
    'a person named in a comment is told, whatever the app calls its own comment action',
    published.length === before + 5 && published.at(-1)?.kind === 1111 && !!published.at(-1)?.tags.some((t) => t[0] === 'p' && t[1] === QA2),
    told || JSON.stringify(published.at(-1)?.tags),
  )
  const sets = (field: string, address: string) => {
    const change = published.at(-1)
    return change?.kind === 1851 && [['a', address], ['K', 'acme.customer'], ['field', field]].every(([tag, value]) => change.tags.some((t) => t[0] === tag && t[1] === value))
  }
  const read = await run('show', context, [customer], {})
  const worded = await refusal(run('describe', context, [customer], { version: read.version, description: 'Orders in March.' }))
  check('a customer takes a text its app lets be written', published.length === before + 6 && sets('description', customer), worded || JSON.stringify(published.at(-1)?.tags))
  const archived = await refusal(run('archive', context, [customer], { resolution: 'Moved away' }))
  check('…and is archived as its app says, with the reason', published.length === before + 7 && sets('archived', customer) && published.at(-1)?.content === 'Moved away' && !!published.at(-1)?.tags.some((t) => t[0] === 'value' && t[1] === 'true'), archived || JSON.stringify(published.at(-1)?.tags))
}
{
  // A comment needs no manifest (SPEC §6.4): a page takes one, and tells who it names, though Leaf declares no comment.
  const { context, published, events } = fixture()
  const quiet = JSON.parse(leafManifest.content)
  quiet.actions = quiet.actions.filter((action: { emits?: { kind?: number } }) => action.emits?.kind !== 1111)
  events[events.indexOf(leafManifest)] = { ...leafManifest, content: JSON.stringify(quiet) }
  const before = published.length
  const said = await refusal(run('comment', context, [created!.address], { body: `nostr:${encodeNpub(QA2)} see this`, mention: encodeNpub(QA2) }))
  const sent = published.at(-1)
  check(
    'a page takes a comment, and the person it names is told, though its app declares none',
    published.length === before + 1 && sent?.kind === 1111 && sent.tags.some((t) => t[0] === 'A' && t[1] === created!.address) && sent.tags.some((t) => t[0] === 'p' && t[1] === QA2),
    said || JSON.stringify(sent?.tags),
  )
}
{
  // Somebody else publishing the same id: the link names neither file, as `links` reads it.
  const { context, events } = fixture()
  const d = created!.address.split(':')[2]
  events.push(event(30842, [['d', d], ['h', FOLDER]], '', QA2))
  const refused = await refusal(run('show', context, [`https://leaf.estiva.app/document/x-${d}`], {}))
  check('…and refuses a link two authors hold, naming both', refused.includes('more than one file') && refused.includes(`30842:${QA2}:${d}`), refused)
}
{
  // Ten newer events of one author under that id push the real file off the page: the link names none, never theirs.
  const { context, events } = fixture()
  const d = created!.address.split(':')[2]
  for (let i = 0; i < 10; i++) events.push(event(30842, [['d', d], ['h', FOLDER]], '', QA2, 1_950_000_000 + i))
  const out = await run('show', context, [`https://leaf.estiva.app/document/x-${d}`], {}).catch((error: Error) => ({ error: error.message }) as Record<string, any>)
  check('…and a full page of one author’s events never opens theirs', out.address === undefined && String(out.error).includes('not a link to a file'), out.error ?? out.address)
}
{
  // A link shape that names no kind asks the kinds its manifest handles (SPEC §7.7): an event of another kind, carrying the same id, is not a second holder.
  const { context, events } = fixture()
  const d = created!.address.split(':')[2]
  events.push(event(31990, [['d', 'wiki'], ['k', '30842'], ['web', 'https://wiki.example'], ['urls', 'https://wiki.example/page/<d>']], '', QA2))
  events.push(event(1, [['d', d]], 'not a file', QA2))
  const out = await run('show', context, [`https://wiki.example/page/${d}`], {}).catch((error: Error) => ({ error: error.message }) as Record<string, any>)
  check('…and a link whose shape names no kind opens the one file holding its id, never counting an event that is not a file', out.address === created!.address, out.error ?? out.address)
}
{
  // QA-2 resolves the thread, then reopens it: show follows the newest, as Leaf's column does.
  const { context, events, comment } = fixture()
  const resolution = (action: string, at: number) => event(9101, [['t', 'resolution'], ['action', action], ['e', comment.id], ['h', FOLDER]], '', QA2, at)
  events.push(resolution('resolved', 1_900_000_010))
  const resolved = await run('show', context, [created!.address], {})
  check('a resolved thread shows as resolved', resolved.comments?.[0]?.resolved === true, JSON.stringify(resolved.comments?.[0]))
  events.push(resolution('reopened', 1_900_000_020))
  const reopened = await run('show', context, [created!.address], {})
  check('…and once reopened, as open again', !reopened.comments?.[0]?.resolved, JSON.stringify(reopened.comments?.[0]))
}
{
  // A newer reopen filed in another team, or in none, does not count: the thread stays resolved, as Peek and Ship show it.
  const { context, events, comment } = fixture()
  const resolution = (action: string, at: number, h?: string) => event(9101, [['t', 'resolution'], ['action', action], ['e', comment.id], ...(h ? [['h', h]] : [])], '', QA2, at)
  events.push(resolution('resolved', 1_900_000_010, FOLDER), resolution('reopened', 1_900_000_020, 'f'.repeat(64)), resolution('reopened', 1_900_000_030))
  const shown = await run('show', context, [created!.address], {})
  check('a reopen filed outside the comment’s team, or in no team, leaves the thread resolved', shown.comments?.[0]?.resolved === true, JSON.stringify(shown.comments?.[0]))
}

console.log('\n— Resolving and reopening a thread (6da3f792) —')
// Without the command (the code before 6da3f792) every check fails on its assertion, not on a throw.
// Every call carries the why an agent's act must (record an-agents-change-says-why-in-its-note), unless a check takes it away.
const resolve = (context: AgentContext, positional: string[], flags: Record<string, string | boolean | undefined>) => {
  const command = fileApp.commands.find((candidate) => candidate.name === 'resolve')
  return (command ? command.run(context, { positional, flags: { note: 'Miky agreed this in the session.', ...flags } } as never) : Promise.resolve({})) as Promise<Record<string, any>>
}
{
  const { context, published, comment } = fixture()
  const refused = await refusal(resolve(context, [created!.address], { thread: comment.id, note: undefined }))
  const blank = await refusal(resolve(context, [created!.address], { thread: comment.id, note: '   ' }))
  check('a resolve with no note, or a blank one, is refused with nothing published: the agent says why', published.length === 0 && /needs --note/.test(refused) && /needs --note/.test(blank), `${refused} | ${blank}`)
}
{
  const { context, published, comment } = fixture()
  const out = await resolve(context, [created!.address], { thread: comment.id })
  const [assertion] = published
  check(
    'resolve is one 9101 about the thread’s opening comment, in that comment’s team, t resolution, action resolved, signed by the agent',
    published.length === 1 && assertion?.kind === 9101 && tag(assertion, 'e') === comment.id && tag(assertion, 'h') === FOLDER &&
      tag(assertion, 't') === 'resolution' && tag(assertion, 'action') === 'resolved' && assertion?.pubkey === SELF &&
      assertion?.content === 'Miky agreed this in the session.',
    JSON.stringify(published.map((e) => [e.kind, e.tags])),
  )
  check('…and says which thread, by its opening words and its place', out.resolved?.thread === comment.id && /agent opening/.test(out.resolved?.opening ?? '') && out.resolved?.quote === 'doing this', JSON.stringify(out))
  const shown = await run('show', context, [created!.address], {})
  check('…and show then reads the thread as resolved', shown.comments?.[0]?.resolved === true, JSON.stringify(shown.comments?.[0]))

  const again = await resolve(context, [created!.address], { thread: comment.id })
  check('resolving a resolved thread publishes nothing and says by whom and when', published.length === 1 && /already resolved, by .+ on \d{2} \w{3} \d{4} \d{2}:\d{2} UTC/.test(String(again.note)), JSON.stringify(again))

  const reopened = await resolve(context, [created!.address], { thread: 'agent opening', reopen: true, note: 'One more question.' })
  const reopen = published[1]
  check(
    'reopen, found by a phrase from the opening comment, is a second 9101 with action reopened and the note as its content',
    published.length === 2 && reopen?.kind === 9101 && tag(reopen, 'action') === 'reopened' && tag(reopen, 'e') === comment.id && reopen?.content === 'One more question.',
    JSON.stringify(published.map((e) => [e.kind, e.tags, e.content])),
  )
  check('…and answers reopened', reopened.reopened?.thread === comment.id, JSON.stringify(reopened))
  const open = await run('show', context, [created!.address], {})
  check(
    '…and show then reads the thread as open, after reading it resolved',
    shown.comments?.[0]?.resolved === true && published.length === 2 && open.comments?.length === 1 && !open.comments[0].resolved,
    JSON.stringify(open.comments?.[0]),
  )
}
{
  const { context, published } = fixture()
  const out = await resolve(context, [created!.address], { thread: 'agent opening', reopen: true })
  check('reopening an open thread publishes nothing', published.length === 0 && /nothing to reopen/.test(String(out.note)), JSON.stringify(out))
}
{
  // A reply's id names its thread; only a top-level message has a state (§6.4), so it is refused, never walked up.
  const { context, events, published, comment } = fixture()
  const reply = event(1111, [['A', created!.address], ['K', '30842'], ['P', SELF], ['e', comment.id, '', QA2], ['k', '1111'], ['p', QA2], ['h', FOLDER]], 'Because you asked.', SELF, 1_900_000_005)
  events.push(reply)
  const refused = await refusal(resolve(context, [created!.address], { thread: reply.id }))
  check('a reply’s id is refused, naming its thread, with nothing published', published.length === 0 && refused.includes(comment.id) && /Nothing was published/.test(refused), refused || JSON.stringify(published))
  const byPrefix = await refusal(resolve(context, [created!.address], { thread: reply.id.slice(0, 12) }))
  check('…and so is a prefix of it, as file show’s ids are often shortened', published.length === 0 && byPrefix.includes(comment.id), byPrefix || JSON.stringify(published))
}
{
  // Someone's resolve signed by a clock running ahead sorts after anything signed now: a reopen now would not count.
  const { context, events, published, comment } = fixture()
  const ahead = Date.now() + 120_000
  events.push(event(9101, [['h', FOLDER], ['e', comment.id], ['t', 'resolution'], ['action', 'resolved'], ['ts', String(ahead)]], '', QA2, Math.floor(ahead / 1000)))
  const refused = await refusal(resolve(context, [created!.address], { thread: comment.id, reopen: true }))
  check('a reopen that would sort before the newest resolve is refused, with nothing published', published.length === 0 && /would not count/.test(refused), refused || JSON.stringify(published))
}
{
  const { context, events, published, comment } = fixture()
  events.push(event(1851, [['a', created!.address], ['field', 'archived'], ['value', 'true'], ['h', FOLDER]], 'Done.', SELF, 1_900_000_050))
  const refused = await refusal(resolve(context, [created!.address], { thread: comment.id }))
  check('a thread on an archived file is refused with nothing published', published.length === 0 && /Archived|archived/.test(refused), refused || JSON.stringify(published))
}

console.log('\n— Changing one section —')
{
  const { context, published, why } = fixture()
  const before = await run('show', context, [created!.address], {})
  const edited = TEXT.replace('- [ ] Who opens the page?', '- [x] Who opens the page?\n\n- [ ] Who reads the comments?')
  const out = await run('describe', context, [created!.address], { version: before.version, description: edited })
  const change = published[0]
  const after = parseBlockDocument(tag(change, 'value') ?? '{}')
  check(
    'file describe is one 1851 on field description, tagged estiva-blocks-1, in the file’s Folder',
    published.length === 1 && change?.kind === 1851 && tag(change, 'field') === 'description' && tag(change, 'content-format') === 'estiva-blocks-1' && tag(change, 'h') === FOLDER,
    JSON.stringify(change?.tags.map((t) => t[0])),
  )
  check('…naming the save it follows: the version show printed', tag(change, 'prev') === before.version, `${tag(change, 'prev')} vs ${before.version}`)
  check('the block the comment is on keeps its id and text', after.content.some((block) => block.id === why.id), JSON.stringify(out.blocks))
  const reread = await run('show', context, [created!.address], {})
  check('…so show still finds the comment on that block', reread.comments?.[0]?.on === 'blocks' && reread.comments?.[0]?.blocks?.[0]?.id === why.id, JSON.stringify(reread.comments?.[0]))
  check('…and the version describe answers is the one show reads next, so a second change is not refused', out.changed?.version === reread.version, `${out.changed?.version} vs ${reread.version}`)
  check('…and nothing is reported detached', out.detached === undefined, JSON.stringify(out.detached))
}
{
  const { context, published, events } = fixture()
  const before = await run('show', context, [created!.address], {})
  // Somebody saves an edit in Leaf after the agent read the text.
  const latest = describeText(tag(events.filter((e) => e.kind === 1851).at(-1), 'value')!, 'blocks', `${TEXT}\n\nKaterina's line.`)
  events.push(event(1851, [['a', created!.address], ['field', 'description'], ['value', latest.value], ['content-format', 'estiva-blocks-1'], ['h', FOLDER]], '', QA2, 1_900_000_100))
  const theirs = events.at(-1)!
  // The agent ticks a box Katerina did not touch, on the text it read before her save.
  // A refusal is an answer too, read by the checks below (the code before ALL-6 refused here).
  const out = await run('describe', context, [created!.address], { version: before.version, description: TEXT.replace('- [ ] Who opens the page?', '- [x] Who opens the page?') }).catch(
    (error: Error) => ({ refused: error.message }) as Record<string, any>,
  )
  check(
    'a change made on a text somebody saved since is merged onto theirs: one change, after their save',
    published.length === 1 && tag(published[0], 'prev') === theirs.id,
    `${published.length} published, prev ${tag(published[0], 'prev')} vs ${theirs.id}`,
  )
  const sent = descriptionText(tag(published[0], 'value') ?? '', 'blocks')
  check('…its text keeping the other person’s line and the agent’s tick', sent.endsWith("Katerina's line.") && sent.includes('- [x] Who opens the page?'), sent)
  check('…and the answer says whose change it was merged onto', /Merged: .*QA-2/.test(out.merged ?? ''), String(out.merged))
}
{
  const { context, published, events } = fixture()
  const before = await run('show', context, [created!.address], {})
  // Somebody rewrites the line under the title after the agent read the text, and the agent rewrites the same line.
  const latest = describeText(tag(events.filter((e) => e.kind === 1851).at(-1), 'value')!, 'blocks', TEXT.replace('Why we are doing this.', 'Why Katerina is doing this.'))
  events.push(event(1851, [['a', created!.address], ['field', 'description'], ['value', latest.value], ['content-format', 'estiva-blocks-1'], ['h', FOLDER]], '', QA2, 1_900_000_100))
  const refused = await refusal(run('describe', context, [created!.address], { version: before.version, description: TEXT.replace('Why we are doing this.', 'Why the agent is doing this.') }))
  check('both changing one block saves nothing, and the refusal names who saved and shows both', published.length === 0 && /as QA-2 left it/.test(refused) && /Why Katerina is doing this/.test(refused), refused || `${published.length} published`)
  const reread = await run('show', context, [created!.address], {})
  check('…and the other person’s words stay', reread.text.includes('Why Katerina is doing this.'), reread.text.slice(0, 120))
}
{
  // A version printed before ALL-6, the text's fingerprint, still only refuses a changed text.
  const { context, published, events } = fixture()
  const latest = describeText(tag(events.filter((e) => e.kind === 1851).at(-1), 'value')!, 'blocks', `${TEXT}\n\nKaterina's line.`)
  events.push(event(1851, [['a', created!.address], ['field', 'description'], ['value', latest.value], ['content-format', 'estiva-blocks-1'], ['h', FOLDER]], '', QA2, 1_900_000_100))
  const refused = await refusal(run('describe', context, [created!.address], { version: '0123456789ab', description: `${TEXT}\n\nThe agent's line.` }))
  check('an older fingerprint version of a changed text is refused with nothing published', published.length === 0 && /changed since you read it/.test(refused), refused || `${published.length} published`)
}
{
  // A version that is no save of this file's text is never a merge's base.
  const { context, published, comment } = fixture()
  const refused = await refusal(run('describe', context, [created!.address], { version: comment.id, description: TEXT }))
  check('a version naming anything but a save of the text is refused with nothing published', published.length === 0 && /is not a saved version/.test(refused), refused || `${published.length} published`)
}
{
  // A save of another file's text in the same team is never this file's base.
  const { context, published, events } = fixture()
  const other = event(1851, [['a', `30842:${SELF}:another-page`], ['field', 'description'], ['value', TEXT], ['h', FOLDER]], '', QA2)
  events.push(other)
  const refused = await refusal(run('describe', context, [created!.address], { version: other.id, description: TEXT }))
  check('a version naming another file’s save in the same team is refused with nothing published', published.length === 0 && /is not a saved version/.test(refused), refused || `${published.length} published`)
}
{
  const { context, published, comment } = fixture()
  const before = await run('show', context, [created!.address], {})
  const out = await run('describe', context, [created!.address], { version: before.version, description: TEXT.replace('Why we are doing this.\n\n', '') })
  check(
    'removing the block a comment is on names that comment as detached',
    published.length === 1 && out.detached?.length === 1 && out.detached[0].id === comment.id,
    JSON.stringify(out.detached ?? out),
  )
  const reread = await run('show', context, [created!.address], {})
  check('…and show then says its blocks are gone, not that it is about the whole file', reread.comments?.[0]?.on === 'blocks no longer in the text', String(reread.comments?.[0]?.on))
}

console.log('\n— Replying —')
{
  const { context, published, comment, why } = fixture()
  const out = await run('comment', context, [created!.address], { body: 'So the shaping starts from a page.', reply: comment.id.slice(0, 12) })
  const reply = published[0]
  check(
    'file comment --reply answers the comment: NIP-22 parent, the document as root, in the file’s Folder',
    published.length === 1 && reply?.kind === 1111 && tag(reply, 'e') === comment.id && tag(reply, 'A') === created!.address && tag(reply, 'h') === FOLDER && tag(reply, 'p') === QA2,
    JSON.stringify(reply?.tags),
  )
  check('…and copies the comment’s place, so the reply sits at the same block and words', tag(reply, 'block') === why.id && tag(reply, 'quote') === 'doing this', JSON.stringify(reply?.tags))
  check('…and says which comment and where', out.repliedTo?.comment === comment.id && out.repliedTo?.on === 'blocks' && out.repliedTo?.quote === 'doing this',JSON.stringify(out.repliedTo))
  const reread = await run('show', context, [created!.address], {})
  check('show lists the reply under that comment', reread.comments?.length === 1 && reread.comments[0].messages?.length === 2, JSON.stringify(reread.comments?.[0]?.messages))
}
{
  // PEEKM-7: what a reply links, as Leaf's comment box tags it — never its own document, nor the comment it answers.
  const { context, published, events, comment } = fixture()
  const otherD = '77777777-2222-4333-8444-555555555555'
  events.push(event(30842, [['d', otherD], ['h', FOLDER]], '', QA2))
  const leafLink = (d: string) => `https://leaf.estiva.app/document/a-page-${d}`
  const parent = `nostr:${encodeNevent({ id: comment.id, relays: [] })}`
  await run('comment', context, [created!.address], { body: `See ${leafLink(otherD)}, and ${leafLink(created!.address.split(':')[2])}, as ${parent} asked.`, reply: comment.id })
  const reply = published[0]
  check(
    'file comment --reply linking another document carries its a, and none for its own document or a q for its parent',
    JSON.stringify(tags(reply, 'a')) === JSON.stringify([`30842:${QA2}:${otherD}`]) && tags(reply, 'q').length === 0,
    JSON.stringify(reply?.tags),
  )
}
{
  const { context, published } = fixture()
  await run('comment', context, [created!.address], { body: 'A new thread.' })
  const top = published[0]
  check('file comment without --reply starts a thread on the whole document', top?.kind === 1111 && tag(top, 'a') === created!.address && tag(top, 'block') === undefined && tag(top, 'e') === undefined, JSON.stringify(top?.tags))
}

console.log('\n— Nothing is written on an archived file (PEEKM-8) —')
{
  const { context, published, events, comment } = fixture()
  const archived = (address: string, on: boolean, at: number) =>
    event(1851, [['a', address], ['field', 'archived'], ['value', on ? 'true' : ''], ['h', FOLDER], ['ts', String(at * 1000)]], '', SELF, at)
  const childD = '66666666-2222-4333-8444-555555555555'
  const child = `30842:${QA2}:${childD}`
  events.push(event(30842, [['d', childD], ['h', FOLDER], ['a', created!.address]], '', QA2), archived(created!.address, true, 1_950_000_000))

  const said = await refusal(run('comment', context, [created!.address], { body: 'Still on it.' }))
  check('file comment on an archived Leaf page is refused with Leaf’s sentence', said === 'Archived. Unarchive it in Peek to comment. Nothing was published.', said)
  const reply = await refusal(run('comment', context, [created!.address], { body: 'Still on it.', reply: comment.id }))
  check('…and so is a reply in one of its threads', reply === 'Archived. Unarchive it in Peek to comment. Nothing was published.', reply)
  const under = await refusal(run('comment', context, [child], { body: 'Still on it.' }))
  check('file comment on a page under it names the document above', under === 'Unarchive the document to comment. Nothing was published.', under)
  check('…and nothing is published', published.length === 0, JSON.stringify(published.map((e) => e.kind)))

  events.push(archived(created!.address, false, 1_950_000_100))
  await run('comment', context, [child], { body: 'Back on it.' })
  check('once the page above is unarchived, file comment on the page under it publishes', published.length === 1 && tag(published[0], 'a') === child, JSON.stringify(published.map((e) => e.kind)))
}

console.log('\n— A mention in the text adds the person (WBD-9) —')
const QA2_NPUB = encodeNpub(QA2)
/** The membership change that adds `person` to `file`, as the Add button writes it (§11.8). */
const addOf = (published: SignedEvent[], person: string) =>
  published.find((e) => e.kind === 1851 && tag(e, 'field') === `member:${person}` && tag(e, 'value') === 'true')
{
  const { context, published } = fixture()
  const before = await run('show', context, [created!.address], {})
  const out = await run('describe', context, [created!.address], { version: before.version, description: `${TEXT}\n\nAsk nostr:${QA2_NPUB} about it.`, mention: QA2_NPUB })
  const [save] = published
  const add = addOf(published, QA2)
  check(
    'file describe naming QA-2 anew writes the save, then the Add for QA-2 in the file’s Folder',
    published.length === 2 && tag(save, 'field') === 'description' && tag(add, 'a') === created!.address && tag(add, 'h') === FOLDER && tag(add, 'p') === QA2 && add?.pubkey === SELF,
    JSON.stringify(published.map((e) => e.tags)),
  )
  check('…the save itself tags nobody it names', !tags(save, 'p').includes(QA2), JSON.stringify(save?.tags))
  check('…and says who was added', out.mentioned?.[0]?.added === `nostr:${QA2_NPUB}`, JSON.stringify(out.mentioned))

  // A typo fix in a text that still names QA-2: no Add, so someone who left stays out.
  const again = await run('show', context, [created!.address], {})
  published.length = 0
  const typo = await run('describe', context, [created!.address], { version: again.version, description: again.text.replace('Why we are', 'Why we’re') })
  check('a later save that still names QA-2 writes only the save, no Add', published.length === 1 && !addOf(published, QA2) && typo.mentioned === undefined, `${published.length} published`)
}
{
  const { context, published } = fixture()
  const before = await run('show', context, [created!.address], {})
  const refused = await refusal(run('describe', context, [created!.address], { version: before.version, description: `${TEXT}\n\nAsk nostr:${QA2_NPUB}.` }))
  check(
    'a mention --mention does not name is refused with nothing published — an npub copied from somebody’s text adds nobody',
    published.length === 0 && /--mention does not/.test(refused),
    refused || `${published.length} published`,
  )
  const fresh = await run('show', context, [created!.address], {})
  const absent = await refusal(run('describe', context, [created!.address], { version: fresh.version, description: `${TEXT}\n\nNobody named.`, mention: QA2_NPUB }))
  check('…and so is a --mention the text does not name', published.length === 0 && /does not mention/.test(absent), absent || `${published.length} published`)
}
{
  const { context, published } = workspace()
  await run('create', context, [], { folder: 'QA', type: 'document', title: 'Mentioning', description: `For nostr:${QA2_NPUB}.`, mention: QA2_NPUB })
  const root = published[0]
  const add = addOf(published, QA2)
  check('file create whose text names QA-2 adds QA-2 to the new file', tag(add, 'a') === `30842:${SELF}:${tag(root, 'd')}` && tag(add, 'h') === FOLDER, JSON.stringify(published.map((e) => e.kind)))
}

console.log('\n— How each link draws (WBD-9) —')
{
  // Leaf's page, read the way Ship's and Leaf's editors save one: a chip, a row, a card, a link on words, and an app URL alone.
  const target = created!.address
  const naddr = `nostr:${addrToNaddr(target)}`
  const reference = (embed?: string) => ({ type: 'text', text: naddr, marks: [{ type: 'reference', attrs: { uri: naddr, ...(embed ? { embed } : {}) } }] })
  const paragraph = (id: string, content: unknown[]) => ({ type: 'paragraph', id, content })
  const url = `https://leaf.estiva.app/document/shaping-${target.split(':')[2]}`
  const doc = {
    type: 'doc',
    content: [
      paragraph('p1', [{ type: 'text', text: 'See ' }, reference(), { type: 'text', text: ' first.' }]),
      paragraph('p2', [reference()]),
      paragraph('p3', [reference('detailed')]),
      paragraph('p4', [{ type: 'text', text: 'Read ' }, { type: 'text', text: 'the plan', marks: [{ type: 'link', attrs: { href: url } }] }, { type: 'text', text: '.' }]),
      paragraph('p5', [{ type: 'text', text: url }]),
    ],
  }
  const page = event(30842, [['d', 'links-page'], ['title', 'Links'], ['h', FOLDER]])
  const text = event(1851, [['a', `30842:${SELF}:links-page`], ['field', 'description'], ['value', JSON.stringify(doc)], ['content-format', 'estiva-blocks-1'], ['h', FOLDER]])
  const { context } = relay([...created!.events, page, text])
  const out = await run('show', context, [`30842:${SELF}:links-page`], {})
  const drawn = (out.links ?? []).map((link: Record<string, string>) => `${link.draws}:${link.to === target ? 'page' : link.to}${link.words ? `:${link.words}` : ''}`)
  check(
    'file show lists each link as it draws: chip in a sentence, row alone, card when chosen, a link on words, an app URL alone as its row',
    JSON.stringify(drawn) === JSON.stringify(['chip:page', 'row:page', 'card:page', `link:${url}:the plan`, 'row:page']),
    JSON.stringify(drawn),
  )
  check('…and the text it prints is unchanged, so describe takes it back as before', out.text.split('\n\n').length === 5, JSON.stringify(out.text))

  // Somebody else publishes a page with the same `d`: the URL now names nothing (§7.7), so it stays a link.
  const lookalike = event(30842, [['d', target.split(':')[2]], ['title', 'Lookalike'], ['h', FOLDER]], '', QA2)
  const twice = relay([...created!.events, page, text, lookalike])
  const after = await run('show', twice.context, [`30842:${SELF}:links-page`], {})
  const lone = after.links?.at(-1)
  check('an app URL whose `d` two authors hold names nothing: it is listed as a link, never a row of either', lone?.draws === 'link' && lone?.to === url, JSON.stringify(lone))
}

console.log('\n— Every verb takes the file’s link (ANA-2) —')
{
  // The link Miky pastes, with a block anchor; each verb writes on the file it names, as by its address.
  const d = created!.address.split(':')[2]
  const link = `https://leaf.estiva.app/document/shaping-the-agent-in-leaf-${d}#block-abc`
  const target = (e: SignedEvent | undefined) => (e ? tag(e, 'a') ?? tag(e, 'A') : undefined)
  {
    const { context, published } = fixture()
    const before = await run('show', context, [link], {})
    await refusal(run('describe', context, [link], { version: before.version, description: `${TEXT}\n\nOne more line.` }))
    check('file describe takes a Leaf link and changes that file’s text', published.length === 1 && target(published[0]) === created!.address && tag(published[0], 'field') === 'description', JSON.stringify(published[0]?.tags))
  }
  {
    const { context, published } = fixture()
    await refusal(run('comment', context, [link], { body: 'From the link.' }))
    check('file comment takes a Leaf link and comments on that file', published.length === 1 && published[0].kind === 1111 && tag(published[0], 'A') === created!.address, JSON.stringify(published[0]?.tags))
  }
  {
    const { context, published } = fixture()
    await refusal(run('summarize', context, [link], { summary: 'Where the agent is shaped.' }))
    check('file summarize takes a Leaf link and changes that file’s summary', published.length === 1 && target(published[0]) === created!.address && tag(published[0], 'field') === 'summary', JSON.stringify(published[0]?.tags))
  }
  {
    const { context, published } = fixture()
    await refusal(run('archive', context, [link], { resolution: 'Shaped.' }))
    check('file archive takes a Leaf link and archives that file', published.length === 1 && target(published[0]) === created!.address && tag(published[0], 'field') === 'archived', JSON.stringify(published[0]?.tags))
  }
  {
    const { context, published, comment } = fixture()
    await refusal(run('resolve', context, [link], { thread: comment.id, note: 'Settled in the session.' }))
    check('file resolve takes a Leaf link and resolves that file’s thread', published.length === 1 && published[0].kind === 9101 && tag(published[0], 'e') === comment.id, JSON.stringify(published[0]?.tags))
  }
  {
    // The `/o/<naddr>` link a type with no link word prints (LIN-6) names the file too.
    const { context, published } = fixture()
    const refused = await refusal(run('comment', context, [`https://leaf.estiva.app/o/${addrToNaddr(created!.address)}`], { body: 'From the /o/ link.' }))
    check('file comment takes an /o/<naddr> link and comments on that file', refused === '' && published.length === 1 && tag(published[0], 'A') === created!.address, refused || JSON.stringify(published[0]?.tags))
  }
  {
    // An naddr smuggled into a query names nothing: the path decides. Nor does an /o/ link on a host no app declares.
    const { context, published, events } = fixture()
    const theirs = `30842:${QA2}:${'0e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b'}`
    events.push(event(30842, [['d', theirs.split(':')[2]], ['h', FOLDER]], '', QA2))
    const smuggled = await refusal(run('comment', context, [`https://leaf.estiva.app/document/shaping-${d}?ref=/o/${addrToNaddr(theirs)}`], { body: 'Meant for the page.' }))
    check('a link whose query carries another file’s /o/ naddr still names the file its path names', smuggled === '' && published.length === 1 && tag(published[0], 'A') === created!.address, smuggled || JSON.stringify(published[0]?.tags))
    const foreign = await refusal(run('comment', context, [`https://evil.example/o/${addrToNaddr(theirs)}`], { body: 'x' }))
    check('…and an /o/ link on a host no app declares is refused, publishing nothing', foreign.includes('is not a link to a file') && published.length === 1, foreign)
  }
  // A link that names no file — a host no app declares, or a message — is the one line `show` prints, with nothing published.
  for (const verb of ['describe', 'comment', 'summarize', 'archive', 'resolve']) {
    const { context, published, comment } = fixture()
    const flags: Record<string, string> = { version: 'x', description: 'x', body: 'x', summary: 'x', resolution: 'x', thread: comment.id, note: 'x' }
    const refused = await refusal(run(verb, context, [`https://example.com/document/shaping-${d}`], flags))
    check(`file ${verb} refuses a link that names no readable file in one line, publishing nothing`, refused.includes('is not a link to a file this key can read') && !refused.includes('\n') && published.length === 0, refused)
  }
}

console.log(failures ? `\n${failures} failed.` : '\nAll file checks passed.')
console.log('— Marking a page (HIGH-5) —')
{
  const MIKY = 'd'.repeat(64)
  const mark = async (maker: string, owner: string | undefined, passages: unknown[]) => {
    const { context, published } = workspace()
    const ctx = context as unknown as { signer: { pubkey: string }; owner?: () => string | undefined }
    ctx.signer.pubkey = maker
    const made = await run('create', context, [], { folder: 'QA', type: 'document', title: 'Meeting', description: 'We ship Friday.\n\nKaterina: the export could wait.' })
    ctx.signer.pubkey = SELF
    ctx.owner = () => owner
    const read = await run('blocks', context, [made.created.address], {})
    const ids = (read.blocks as { id: string }[]).map((b) => b.id)
    const before = published.length
    const refused = await refusal(run('mark', context, [made.created.address], { pin: read.pin, word: 'decision', title: 'Ship Friday', passages: JSON.stringify(passages.map((p) => (p === 0 ? { blocks: [ids[0]], words: 'ship Friday' } : { blocks: [ids[1]] }))) }))
    return { refused, wrote: published.slice(before), page: made.created.address as string }
  }
  const other = await mark(QA2, MIKY, [0, 1])
  const [h] = other.wrote
  check(
    'file mark on a page QA-2 made signs one highlight, filed in the page’s team, from the page, naming QA-2 and nobody else',
    other.wrote.length === 1 && h.kind === 30852 && h.pubkey === SELF && tag(h, 'k') === 'osnova.highlight' && tag(h, 'h') === FOLDER &&
      tag(h, 'o') === other.page.split(':')[2] && JSON.stringify(tags(h, 'p')) === JSON.stringify([QA2]),
    other.refused || JSON.stringify(h?.tags),
  )
  const own = await mark(MIKY, MIKY, [0])
  check('…and on a page the person this agent works for made, names nobody', own.wrote.length === 1 && tags(own.wrote[0], 'p').length === 0, own.refused || JSON.stringify(own.wrote[0]?.tags))
  const unknown = await mark(QA2, undefined, [0])
  check('…and with no owner from Estiva ID, refuses with nothing published', unknown.wrote.length === 0 && unknown.refused.includes('no owner'), unknown.refused)
  const twice = await mark(QA2, MIKY, [0, 0])
  check('…and refuses the same passage twice in one mark, nothing published', twice.wrote.length === 0 && twice.refused.includes('same words'), twice.refused)
}

process.exit(failures ? 1 : 0)
