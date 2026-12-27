/**
 * `file act` (ANE-3): what can be changed on a file of an app this release was
 * not built for, and changing it. What is listed, what goes on the wire, and
 * what is refused with nothing published. And an open session learning a new
 * app's links.
 *
 * Offline, over an in-memory relay, with a made-up app: a `30852` whose type is
 * `acme.customer`.
 */
import { createHash } from 'node:crypto'
import type { SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { fileApp } from '../lib/agent/apps/file'
import { commentLinkTags, fileOfLink, printedLinks } from '../lib/agent/links'
import { withAddedApps } from './added-apps'
import { timesRead, withListRead } from './list-read'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail && !condition ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const SELF = 'a'.repeat(64)
const OWNER = 'b'.repeat(64)
const OTHER = 'c'.repeat(64)
const APP = 'd'.repeat(64)
const TEAM = '11111111-2222-3333-4444-555555555555'
const D = '99999999-2222-4333-8444-555555555555'
const CUSTOMER = `30852:${OTHER}:${D}`
const TYPE = 'acme.customer'
const HOST = 'https://crm.example'
const tag = (event: SignedEvent | undefined, name: string) => event?.tags.find((t) => t[0] === name)

let seq = 0
const event = (kind: number, tags: string[][], content = '', pubkey = OTHER): SignedEvent =>
  ({ id: createHash('sha256').update(`act${seq}`).digest('hex'), pubkey, created_at: 1_760_000_000 + seq++, kind, tags, content, sig: '' }) as SignedEvent

const change = (id: string, field: string, input: Record<string, unknown>) =>
  ({ id, label: id, description: `Set ${field}.`, effect: 'writes', appliesTo: TYPE, emits: { kind: 1851, field }, input })

/** The made-up app; `stageField` gives `set-stage` to another field, as a manifest that changed would. */
const manifest = () =>
  event(
    31990,
    [['d', 'crm'], ['k', TYPE], ['web', `${HOST}/o/<bech32>`, 'naddr'], ['urls', `${HOST}/customer/<slug>-<d>`]],
    JSON.stringify({
      name: 'CRM',
      records: { changeKind: 1851, targetTag: 'a', fieldTag: 'field', valueTag: 'value', order: ['ts', 'created_at', 'id'], rule: 'last-write-wins-per-field' },
      vocabularies: {
        stages: [{ value: 'lead', label: 'Lead', stage: 'open' }, { value: 'won', label: 'Won', stage: 'done' }],
        sizes: [{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }],
        archived: [{ value: '', label: 'Active' }, { value: 'true', label: 'Archived' }],
      },
      projections: {
        [TYPE]: {
          widget: ['card'],
          noun: 'customer',
          slots: {
            title: { fold: 'title' },
            status: { fold: 'stage', map: 'stages', default: 'lead' },
            meta: [{ label: 'Owner', fold: 'owner', as: 'pubkey' }, { label: 'Met', fold: 'met' }, { fold: 'code' }],
          },
        },
      },
      actions: [
        change('set-stage', 'stage', { type: 'string', enum: 'stages' }),
        change('set-size', 'size', { type: 'string', enum: 'sizes' }),
        change('set-owner', 'owner', { type: 'pubkey' }),
        change('set-city', 'city', { type: 'string' }),
        change('set-met', 'met', { type: 'date' }),
        change('rename', 'title', { type: 'string' }),
        change('set-summary', 'summary', { type: 'string' }),
        change('archive', 'archived', { type: 'string', enum: 'archived' }),
        change('remove', 'deleted', { type: 'string' }),
      ],
    }),
    APP,
  )

function relay(start: SignedEvent[], owner: string | undefined = OWNER) {
  const events = [...start]
  const published: SignedEvent[] = []
  const matches = (e: SignedEvent, filter: Record<string, unknown>) =>
    (!Array.isArray(filter.ids) || filter.ids.includes(e.id)) &&
    (!Array.isArray(filter.kinds) || filter.kinds.includes(e.kind)) &&
    (!Array.isArray(filter.authors) || filter.authors.includes(e.pubkey)) &&
    Object.entries(filter).every(([key, wanted]) => !key.startsWith('#') || (wanted as string[]).some((v) => e.tags.some((t) => t[0] === key.slice(1) && t[1] === v)))
  const nip01 = async (filters: Record<string, unknown>[]) => {
    const found = new Map<string, SignedEvent>()
    for (const filter of filters) {
      const hits = events.filter((e) => matches(e, filter)).sort((a, b) => b.created_at - a.created_at)
      for (const e of typeof filter.limit === 'number' ? hits.slice(0, filter.limit) : hits) found.set(e.id, e)
    }
    return [...found.values()]
  }
  const context = {
    relayUrl: 'wss://workspace.example',
    owner: () => owner,
    relay: {
      queryAll: withListRead(() => events, nip01),
      queryTimes: timesRead(() => events),
      publish: async (e: SignedEvent) => (published.push(e), events.push(e), { ok: true, eventId: e.id }),
    },
    signer: { pubkey: SELF, sign: async (e: SignedEvent) => ({ ...e, id: createHash('sha256').update(JSON.stringify(e)).digest('hex'), sig: '' }) },
  } as unknown as AgentContext
  return { context, published, events }
}

const people = [event(0, [], JSON.stringify({ name: 'Miky' }), OWNER), event(0, [], JSON.stringify({ name: 'Kat' }), OTHER)]
const customer = () => event(30852, [['d', D], ['k', TYPE], ['h', TEAM], ['set', 'title', 'Test customer'], ['set', 'owner', OTHER], ['set', 'met', '2026-12-01'], ['set', 'code', 'C-7'], ['set', 'stage', 'lead']])
const world = (...more: SignedEvent[]) => withAddedApps([...people, manifest(), customer(), ...more], OWNER, OTHER)

const command = fileApp.commands.find((one) => one.name === 'act')
const act = (context: AgentContext, flags: Record<string, string> = {}, file = CUSTOMER) =>
  (command ? command.run(context, { positional: [file], flags } as never) : Promise.resolve({})) as Promise<Record<string, any>>
const refusal = (promise: Promise<unknown>) => promise.then(() => '', (error: Error) => error.message)
const why = { note: 'Miky asked for it' }

{
  const { context, published } = relay(world())
  const out = await act(context)
  const ids = (out.actions ?? []).map((a: { action: string }) => a.action).join()
  check('lists what the app shares, without the title, summary, archive and delete', ids === 'set-stage,set-size,set-owner,set-city', ids)
  const stage = out.actions?.[0]
  check('a choice says what it takes', JSON.stringify(stage?.choices) === JSON.stringify([{ value: 'lead', label: 'Lead' }, { value: 'won', label: 'Won' }]), JSON.stringify(stage))
  check('the choice it is at is said by its name', stage?.current === 'Lead', JSON.stringify(stage))
  check('a person is named', out.actions?.[2]?.current === 'Kat', JSON.stringify(out.actions?.[2]))
  check('a value of an unknown kind is shown with why it cannot be changed', out.shownOnly?.[0]?.current === '2026-12-01' && /does not know/.test(out.shownOnly[0].why), JSON.stringify(out.shownOnly))
  check('listing publishes nothing', published.length === 0)
  const shown = (await fileApp.commands.find((one) => one.name === 'show')!.run(context, { positional: [CUSTOMER], flags: {} } as never)) as Record<string, any>
  check('show says its stage, its owner and its other values', shown.status === 'Lead' && JSON.stringify(shown.properties) === JSON.stringify([{ label: 'Owner', value: 'Kat' }, { label: 'Met', value: '2026-12-01' }, { label: 'code', value: 'C-7' }]), JSON.stringify([shown.status, shown.properties]))
}
{
  const { context, published, events } = relay(world())
  const out = await act(context, { action: 'set-stage', value: 'won', ...why })
  const [one] = published
  const root = events.find((e) => e.kind === 30852)
  check(
    'a stage is one change naming the file, its type, its team, the stage it means, what it follows and why',
    published.length === 1 && one.kind === 1851 && one.pubkey === SELF && tag(one, 'a')?.[1] === CUSTOMER && tag(one, 'O')?.[1] === D && tag(one, 'K')?.[1] === TYPE &&
      tag(one, 'h')?.[1] === TEAM && tag(one, 'field')?.[1] === 'stage' && tag(one, 'value')?.[1] === 'won' && tag(one, 'stage')?.join() === 'stage,stage,done' &&
      tag(one, 'prev')?.[1] === root?.id && one.content === why.note,
    JSON.stringify(published),
  )
  check('and the answer says from what to what', out.from === 'Lead' && out.to === 'Won', JSON.stringify(out))
  await act(context, { action: 'set-stage', value: 'won', ...why })
  check('the same value again publishes nothing', published.length === 1)
}
{
  const { context, published } = relay(world())
  await act(context, { action: 'set-size', value: 'large', ...why })
  check('a choice is taken by its label, on a field no card draws', tag(published[0], 'field')?.[1] === 'size' && tag(published[0], 'value')?.[1] === 'l' && !tag(published[0], 'stage'), JSON.stringify(published))
  await act(context, { action: 'set-city', value: 'Prague', ...why })
  check('text is written as given', tag(published[1], 'value')?.[1] === 'Prague', JSON.stringify(published[1]))
}
{
  const { context, published } = relay(world())
  await act(context, { action: 'set-owner', value: OWNER, ...why })
  check('a person is placed on the file as a card places them', tag(published[0], 'value')?.[1] === OWNER && tag(published[0], 'p')?.[1] === OWNER, JSON.stringify(published))
  await act(context, { action: 'set-owner', value: '', ...why })
  check('an empty value clears them and places nobody', tag(published[1], 'value')?.[1] === '' && !tag(published[1], 'p'), JSON.stringify(published[1]))
}

/** Each is refused with a reason, and nothing reaches the relay. */
const refuses = async (label: string, flags: Record<string, string>, reason: RegExp, start = world(), file = CUSTOMER, owner: string | undefined = OWNER) => {
  const { context, published } = relay(start, owner)
  const said = await refusal(act(context, flags, file))
  check(label, reason.test(said) && published.length === 0, `${said} · ${published.length} published`)
}
await refuses('a stage that is not a choice is refused with the choices', { action: 'set-stage', value: 'lost', ...why }, /not a choice.*lead \(Lead\), won \(Won\)/)
await refuses('a value of an unknown kind is refused as one', { action: 'set-met', value: '2027-01-01', ...why }, /set-met \(a kind of value this version does not know\)|Shown but not changed here/)
await refuses('a title is refused', { action: 'rename', value: 'X', ...why }, /title/)
await refuses('a summary names its own command', { action: 'set-summary', value: 'X', ...why }, /file summarize/)
await refuses('an archive names its own command', { action: 'archive', value: 'true', ...why }, /file archive/)
await refuses('a delete is refused', { action: 'remove', value: 'true', ...why }, /deleted/)
await refuses('a change without why is refused', { action: 'set-stage', value: 'won' }, /--note/)
await refuses("a service's key is not a person", { action: 'set-owner', value: APP, ...why }, /service/)
await refuses('a key outside the workspace is not a person', { action: 'set-owner', value: 'e'.repeat(64), ...why }, /not a member/)
const archived = () => world(event(1851, [['a', CUSTOMER], ['O', D], ['K', TYPE], ['field', 'archived'], ['value', 'true'], ['h', TEAM]]))
await refuses('an archived file is refused', { action: 'set-stage', value: 'won', ...why }, /[Aa]rchived/, archived())
await refuses(
  'a file whose app is not added is refused',
  { action: 'set-stage', value: 'won', ...why },
  /No app here opens/,
  withAddedApps([...people, customer()], OWNER, OTHER),
)

// A signal: only on the word of the person this agent works for (Miky, 27 Dec 2026).
const E = '88888888-2222-4333-8444-555555555555'
const ENTRY = `30852:${SELF}:${E}`
const entry = (word: string, decider = SELF) =>
  withAddedApps(
    [
      ...people,
      event(30852, [['d', E], ['k', 'osnova.highlight'], ['h', TEAM], ['set', 'title', 'We ship on Friday'], ['set', 'word', word]], '', SELF),
      event(1851, [['a', ENTRY], ['O', E], ['K', 'osnova.highlight'], ['field', 'decider'], ['value', decider], ['p', decider], ['h', TEAM]], '', SELF),
    ],
    OWNER,
    OTHER,
  )
const said = { note: 'in a Claude session, 27 Dec' }
const accept = { action: 'set-highlight-status', value: 'accepted', ...said }
await refuses('a signal is not answered on the agent’s own call', accept, /--by/, entry('decision'), ENTRY)
await refuses('nor on the word of someone it does not work for', { ...accept, by: OTHER }, /only the person you work for/, entry('decision'), ENTRY)
{
  // `undefined` would take the default owner, so an agent with none is made here.
  const { context, published } = relay(entry('decision'))
  ;(context as { owner?: unknown }).owner = () => undefined
  const said = await refusal(act(context, { ...accept, by: OWNER }, ENTRY))
  check('nor when nobody is known to steer it', /no owner/.test(said) && published.length === 0, said)
}
{
  const { context, published } = relay(entry('decision'))
  await act(context, { ...accept, by: OWNER }, ENTRY)
  check(
    'on their word it is accepted, theirs, and the history says so',
    published.length === 2 && tag(published[0], 'field')?.[1] === 'decider' && tag(published[0], 'value')?.[1] === OWNER && tag(published[1], 'field')?.[1] === 'status' &&
      tag(published[1], 'value')?.[1] === 'accepted' && tag(published[1], 'stage')?.join() === 'stage,status,accepted' && published.every((e) => e.content === 'Miky said so: in a Claude session, 27 Dec'),
    JSON.stringify(published),
  )
}
{
  const { context, published } = relay(entry('decision'))
  const relayOf = context.relay as unknown as { publish: (e: SignedEvent) => Promise<{ ok: boolean; reason?: string }> }
  const takes = relayOf.publish
  relayOf.publish = async (e) => (tag(e, 'field')?.[1] === 'status' ? { ok: false, reason: 'restricted: no' } : takes(e))
  const said = await refusal(act(context, { ...accept, by: OWNER }, ENTRY))
  check(
    'accepted by half, it says who is named on it and that it is not accepted',
    published.length === 1 && /refused .*restricted: no/.test(said) && /was changed to Miky, and that stands; We ship on Friday is not accepted/.test(said),
    said,
  )
}
{
  const { context, published } = relay(entry('decision', OTHER))
  await act(context, { ...accept, by: OWNER }, ENTRY)
  check('another person already named as its decider stays', published.length === 1 && tag(published[0], 'field')?.[1] === 'status', JSON.stringify(published))
}
await refuses('a To-do has no answer here', { ...accept, by: OWNER }, /no action .*A To-do is answered in Ship/, entry('todo'), ENTRY)
await refuses('a comment’s link does not stand for their word', { ...accept, by: OWNER, note: 'approved in https://ship.estiva.app/o/x' }, /cannot stand for their word/, entry('decision'), ENTRY)
{
  const { context } = relay(entry('todo'))
  const out = await act(context, {}, ENTRY)
  check('a To-do lists nothing, and says where it is answered', out.actions?.length === 0 && /answered in Ship/.test(out.note), JSON.stringify(out))
}
{
  const replaced = [...entry('decision'), event(1851, [['a', ENTRY], ['O', E], ['K', 'osnova.highlight'], ['field', 'status'], ['value', 'superseded'], ['h', TEAM]], '', SELF)]
  await refuses('a replaced Decision is brought back in Ship', { ...accept, by: OWNER }, /brought back in Ship/, replaced, ENTRY)
}

// A new type's links: the path its app declares, naming no kind, and the /o/ link `file show` prints (§7.7).
{
  const { context } = relay(withAddedApps([...people, customer(), manifest()], OWNER, OTHER))
  const own = `${HOST}/customer/test-customer-${D}`
  const shown = (await fileApp.commands.find((one) => one.name === 'show')!.run(context, { positional: [CUSTOMER], flags: {} } as never)) as { url?: string }
  check('the link shown for a customer reads back as that customer', !!shown.url?.startsWith(`${HOST}/o/naddr1`) && (await fileOfLink(context, shown.url).catch((e: Error) => e.message)) === CUSTOMER, String(shown.url))
  const [printed] = await printedLinks(context, `See ${own} today.`, 'marker').catch((e: Error) => [{ to: e.message, draws: 'link' as const }])
  check("the app's own link in a text draws as the customer", printed?.to === CUSTOMER && printed.draws === 'chip', JSON.stringify(printed))
  const tags = await commentLinkTags(context, `See ${own} today.`, { file: `30851:${OTHER}:${'9'.repeat(8)}-1111-4111-8111-111111111111` }).catch((e: Error) => [[e.message]])
  check('a comment holding it names the customer', tags.some((t) => t[0] === 'a' && t[1] === CUSTOMER), JSON.stringify(tags))
}

// An open session: the apps are read again after five minutes, on use.
{
  const before = withAddedApps([...people, customer()], OWNER, OTHER)
  const { context, events } = relay(before)
  const link = `${HOST}/customer/test-customer-${D}`
  const real = Date.now
  let now = real()
  Date.now = () => now
  try {
    // Another app's manifest is there, so the first answer is a list worth keeping.
    const other = event(31990, [['d', 'other'], ['k', 'other.thing'], ['web', 'https://other.example/o/<bech32>', 'naddr']], JSON.stringify({ name: 'Other' }), 'e'.repeat(64))
    events.push(other)
    const roster = events.find((e) => e.kind === 13534)!
    roster.tags.push(['member', other.pubkey, 'app', 'service'])
    check('a link of an app not added names no file', /not a link to a file/.test(await refusal(fileOfLink(context, link))))
    events.push(manifest())
    roster.tags.push(['member', APP, 'app', 'service'])
    // Used in between, as a busy session is: a use does not put the re-read off.
    now += 3 * 60_000
    check('inside the five minutes the list it read still answers', /not a link to a file/.test(await refusal(fileOfLink(context, link))))
    now += 2 * 60_000
    check('five minutes after it is added, the open session reads its link', (await fileOfLink(context, link).catch((e: Error) => e.message)) === CUSTOMER)
    // The next read of the apps fails once: the link still reads, and the app is not forgotten.
    now += 5 * 60_000
    const relayOf = context.relay as { queryAll: (filters: Record<string, unknown>[]) => Promise<SignedEvent[]> }
    const answers = relayOf.queryAll
    let failed = 0
    relayOf.queryAll = async (filters) => {
      if (filters.some((f) => (f.kinds as number[] | undefined)?.includes(31990)) && (failed += 1)) throw new Error('the relay is busy')
      return answers(filters)
    }
    const during = await fileOfLink(context, link).catch((e: Error) => e.message)
    check('a failed re-read keeps the apps it knew', during === CUSTOMER && failed > 0, `${during} · ${failed} failed`)
  } finally {
    Date.now = real
  }
}

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
