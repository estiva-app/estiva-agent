/**
 * `file add-to-initiative` and the initiatives `show` prints (CLA-1): any file
 * put in an initiative, or taken out, by the entry Ship's Add to initiative
 * writes — a `kind:1851` on the topic setting `lists:<file id>`, in the
 * topic's team, following the entry before it (SPEC §6.14) — and what is
 * refused with nothing published.
 *
 * Offline, over an in-memory relay that keeps what is published, with a
 * Leaf-shaped app for the file and a Peek-shaped one for the topic.
 */
import { createHash } from 'node:crypto'
import type { SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { timesRead, withListRead } from './list-read'
import { fileApp } from '../lib/agent/apps/file'
import { withAddedApps } from './added-apps'

// Read as the code has it: before CLA-1 there is no such module, and the checks fail on their assertions.
type Printed = (context: AgentContext, file: string) => Promise<unknown>
const { printedInitiatives } = (await import('../lib/agent/apps/initiatives').catch(() => ({}))) as { printedInitiatives?: Printed }

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const LEAF_KEY = 'd'.repeat(64)
const PEEK_KEY = 'e'.repeat(64)
const TEAM = '11111111-2222-3333-4444-555555555555'
const HIDDEN_TEAM = '99999999-2222-3333-4444-555555555555'
const DOC = `30842:${SELF}:doc1`
const TOPIC = `30840:${OTHER}:topic1`
const tag = (event: SignedEvent | undefined, name: string) => event?.tags.find((t) => t[0] === name)?.[1]

let seq = 0
const event = (kind: number, tags: string[][], content = '', pubkey = SELF, created_at = 1_760_000_000 + seq): SignedEvent =>
  ({ id: createHash('sha256').update(`${seq++}`).digest('hex'), pubkey, created_at, kind, tags, content, sig: '' }) as SignedEvent

/** A relay answering NIP-01 filters over `events`; what is published is kept, so a read after a write sees it. */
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
    relay: {
      queryAll,
      queryTimes: timesRead(() => events),
      publish: async (e: SignedEvent) => (published.push(e), events.push(e), { ok: true, eventId: e.id }),
    },
    signer: {
      pubkey: SELF,
      sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e)).digest('hex'), sig: '' }),
    },
  } as unknown as AgentContext
  return { context, published }
}

const app = (name: string, kind: number, noun: string) => ({
  name,
  records: {
    changeKind: 1851, targetTag: 'a', fieldTag: 'field', valueTag: 'value', order: ['ts', 'created_at', 'id'],
    rule: 'last-write-wins-per-field', hiddenWhen: { field: 'archived', equals: 'true' },
  },
  projections: { [kind]: { widget: 'card', noun, slots: { title: { tag: 'title', fold: 'title' } } } },
  actions: [{ id: 'rename', label: 'Rename', effect: 'writes', appliesTo: [String(kind)], emits: { kind: 1851, field: 'title' }, input: { type: 'string' } }],
  vocabularies: { archived: [{ value: '', label: 'Active', colour: 'neutral' }, { value: 'true', label: 'Archived', colour: 'muted' }] },
})

/** One Leaf page, the topic "Roadmap" in a team listed for the key, and "Elsewhere" in one that is not. */
function workspace({ docArchived = false, topicArchived = false, listed = false } = {}) {
  return relay(withAddedApps([
    event(31990, [['d', 'estiva-leaf'], ['k', '30842']], JSON.stringify(app('Leaf', 30842, 'document')), LEAF_KEY),
    event(31990, [['d', 'estiva-peek'], ['k', '30840']], JSON.stringify(app('Peek', 30840, 'topic')), PEEK_KEY),
    event(39000, [['d', TEAM], ['name', 'Steer']], '', PEEK_KEY),
    event(30842, [['d', 'doc1'], ['title', 'Plan'], ['h', TEAM]]),
    event(30840, [['d', 'topic1'], ['title', 'Roadmap'], ['h', TEAM]], '', OTHER),
    event(30840, [['d', 'topic2'], ['title', 'Elsewhere'], ['h', HIDDEN_TEAM]], '', OTHER),
    ...(docArchived ? [event(1851, [['a', DOC], ['field', 'archived'], ['value', 'true'], ['h', TEAM]])] : []),
    ...(listed ? [event(1851, [['a', TOPIC], ['O', 'topic1'], ['field', 'lists:doc1'], ['value', 'true'], ['h', TEAM], ['o', 'doc1']])] : []),
    ...(topicArchived ? [event(1851, [['a', TOPIC], ['field', 'archived'], ['value', 'true'], ['h', TEAM]], '', OTHER)] : []),
  ]))
}

// Without the commands (the code before CLA-1) every check fails on its assertion, not on a throw.
const add = fileApp.commands.find((candidate) => candidate.name === 'add-to-initiative')
const run = (context: AgentContext, positional: string[], flags: Record<string, string | boolean> = {}) =>
  (add ? add.run(context, { positional, flags } as never) : Promise.resolve({})) as Promise<Record<string, unknown>>
const refusal = (promise: Promise<unknown>) => promise.then(() => '', (error: Error) => error.message)
const printed = (context: AgentContext, id: string) => (printedInitiatives ? printedInitiatives(context, id) : Promise.resolve(undefined))

{
  const { context, published } = workspace()
  check('show says a file in no initiative is in none', (await printed(context, 'doc1')) === 'none', JSON.stringify(await printed(context, 'doc1')))

  const out = await run(context, [DOC, 'Roadmap'])
  const entry = published[0]
  const root = (await context.relay.queryAll([{ kinds: [30840], '#d': ['topic1'] }] as never))[0] as SignedEvent
  check(
    'add is one 1851 on the topic setting lists:<file id> to true, in the topic’s team, signed by the agent',
    published.length === 1 && entry?.kind === 1851 && tag(entry, 'a') === TOPIC && tag(entry, 'field') === 'lists:doc1' && tag(entry, 'value') === 'true' && tag(entry, 'h') === TEAM && entry?.pubkey === SELF,
    JSON.stringify(entry?.tags),
  )
  check('the entry names the file’s id in o, and follows the topic’s first record (prev)', tag(entry, 'o') === 'doc1' && tag(entry, 'prev') === root?.id, `${tag(entry, 'o')} ${tag(entry, 'prev')}`)
  const after = out.initiatives as { title: string; address: string }[] | undefined
  check('the answer lists the initiatives read back after the write', Array.isArray(after) && after.length === 1 && after[0].title === 'Roadmap' && after[0].address === TOPIC, JSON.stringify(after))
  const shown = (await printed(context, 'doc1')) as { title: string }[] | undefined
  check('show then names the initiative', Array.isArray(shown) && shown[0]?.title === 'Roadmap', JSON.stringify(shown))

  const again = await run(context, [DOC, 'roadmap'])
  check('adding it again publishes nothing and says it is already there', published.length === 1 && /already in that initiative/.test(String(again.note)), String(again.note))

  const removed = await run(context, [DOC, 'Roadmap'], { remove: true })
  const off = published[1]
  check(
    '--remove is the same entry set to false, following the entry it undoes',
    published.length === 2 && tag(off, 'field') === 'lists:doc1' && tag(off, 'value') === 'false' && tag(off, 'prev') === entry?.id && tag(off, 'h') === TEAM,
    JSON.stringify(off?.tags),
  )
  check('after --remove the file is in none', removed.initiatives === 'none' && (await printed(context, 'doc1')) === 'none', JSON.stringify(removed.initiatives))

  const notIn = await refusal(run(context, [DOC, 'Roadmap'], { remove: true }))
  check('removing from one it is not in says so, with nothing published', published.length === 2 && /nothing to take out\. It is in none/.test(notIn), notIn)
}

{
  const { context, published } = workspace()
  const why = await refusal(run(context, [DOC, 'Elsewhere']))
  check('an initiative in a team the relay does not list for this key is not offered, and nothing is published', published.length === 0 && /No initiative matches/.test(why), why)
}

{
  const { context, published } = workspace({ topicArchived: true })
  const why = await refusal(run(context, [DOC, TOPIC]))
  check('an archived initiative is refused by name, with nothing published', published.length === 0 && /archived/.test(why), why)
}

{
  const { context, published } = workspace({ topicArchived: true, listed: true })
  const shown = (await printed(context, 'doc1')) as { title: string }[] | undefined
  check('a file in an archived initiative still shows it', Array.isArray(shown) && shown[0]?.title === 'Roadmap', JSON.stringify(shown))
  const why = await refusal(run(context, [DOC, 'Roadmap'], { remove: true }))
  check('taking a file out of an archived initiative is refused, its list being read-only, with nothing published', published.length === 0 && /Roadmap is archived/.test(why), why)
}

{
  const { context, published } = workspace({ docArchived: true })
  const why = await refusal(run(context, [DOC, 'Roadmap']))
  check('an archived file is refused, with nothing published', published.length === 0 && /rchived/.test(why), why)
}

{
  const { context, published } = workspace()
  const why = await refusal(run(context, [`30023:${SELF}:post`, 'Roadmap']))
  check('a kind no initiative lists is refused, with nothing published', published.length === 0 && /lists projects, issues, pages and topics/.test(why), why)
  const self = await refusal(run(context, [TOPIC, TOPIC]))
  check('an initiative cannot list itself', published.length === 0 && /cannot list itself/.test(self), self)
}

{
  // ANA-2: the page's Leaf link, as Miky pastes it, names the page as its address does — Leaf's manifest declares the shape (§7.7).
  const PAGE_ID = '2f6c3e1a-8b4d-4c7e-9a21-5d3b7e9f0c14'
  const leaf = event(31990, [['d', 'estiva-leaf'], ['k', '30842'], ['web', 'https://leaf.estiva.app'], ['urls', 'https://leaf.estiva.app/document/<slug>-<d>', '30842']], JSON.stringify(app('Leaf', 30842, 'document')), LEAF_KEY)
  const { context, published } = relay(withAddedApps([
    leaf,
    event(31990, [['d', 'estiva-peek'], ['k', '30840']], JSON.stringify(app('Peek', 30840, 'topic')), PEEK_KEY),
    event(39000, [['d', TEAM], ['name', 'Steer']], '', PEEK_KEY),
    event(30842, [['d', PAGE_ID], ['title', 'Plan'], ['h', TEAM]]),
    event(30840, [['d', 'topic1'], ['title', 'Roadmap'], ['h', TEAM]], '', OTHER),
  ]))
  const linked = await refusal(run(context, [`https://leaf.estiva.app/document/plan-${PAGE_ID}#block-abc`, 'Roadmap']))
  check('add-to-initiative takes the page’s Leaf link and lists that page', linked === '' && published.length === 1 && tag(published[0], 'field') === `lists:${PAGE_ID}` && tag(published[0], 'a') === TOPIC, linked || JSON.stringify(published[0]?.tags))
  const stray = await refusal(run(context, [`https://example.com/document/plan-${PAGE_ID}`, 'Roadmap']))
  check('…and refuses a link that names no readable file in one line, publishing nothing more', published.length === 1 && /is not a link to a file this key can read/.test(stray) && !stray.includes('\n'), stray)
}

if (failures) {
  console.log(`\n${failures} failed`)
  process.exit(1)
}
console.log('\nall passed')
