/**
 * `ship show` reads only the file it is asked about (APP-6), and answers
 * exactly what reading the whole workspace answers: for a ref, a short id, an
 * address, part of a title, a renamed title, a project and its issues (one
 * moved in among them), an issue moved out, an issue archived with its
 * project, and the same refusal for a reference that names two issues.
 * History lists who changed which field and when, a save of the text as a
 * numbered version with its length, and the old text only when asked for.
 *
 * Offline, over an in-memory relay holding the conformance fixture
 * (production events) and the manifest Ship published. The whole-workspace
 * answer is the same command over a relay whose search answers a full page,
 * which only a whole read can settle. Asserted on the printed answer and on
 * what the relay was asked.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-keeps-every-change-for-good.md
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, type SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { shipApp } from '../lib/agent/apps/ship'
import { loadWorkspace } from '../lib/agent/apps/ship-workspace'
import { withListRead } from './list-read'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

const tag = (event: SignedEvent | undefined, name: string) => event?.tags.find((t) => t[0] === name)?.[1]
const addressOf = (e: SignedEvent) => `${e.kind}:${e.pubkey}:${tag(e, 'd')}`

/**
 * A relay answering NIP-01 filters over `events`, and NIP-50 search as the
 * production relay does (SPEC §5.2): every typed word starts a word of a
 * change's title or ref value. `fullSearch` answers every search with a full
 * page, so `show` must read the whole workspace. `asked` records every filter.
 */
function relay(events: SignedEvent[], { fullSearch = false } = {}) {
  const asked: Record<string, unknown>[] = []
  const values = (e: SignedEvent, name: string) => e.tags.filter((t) => t[0] === name).map((t) => t[1])
  const matches = (e: SignedEvent, filter: Record<string, unknown>) =>
    (!Array.isArray(filter.ids) || filter.ids.includes(e.id)) &&
    (!Array.isArray(filter.kinds) || filter.kinds.includes(e.kind)) &&
    (!Array.isArray(filter.authors) || filter.authors.includes(e.pubkey)) &&
    Object.entries(filter).every(([key, wanted]) => !key.startsWith('#') || (wanted as string[]).some((v) => values(e, key.slice(1)).includes(v)))
  const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const found = (e: SignedEvent, search: string) =>
    ['title', 'ref'].includes(tag(e, 'field') ?? '') && words(search).every((w) => words(tag(e, 'value') ?? '').some((v) => v.startsWith(w)))
  const answer = (filters: Record<string, unknown>[]) => {
    asked.push(...filters)
    const out = new Map<string, SignedEvent>()
    for (const filter of filters) {
      const { search, ...rest } = filter as { search?: string }
      let hits = events.filter((e) => matches(e, rest) && (search === undefined || found(e, search)))
      if (search !== undefined && fullSearch) hits = events.filter((e) => e.kind === 1851)
      hits.sort((a, b) => b.created_at - a.created_at)
      for (const e of typeof filter.limit === 'number' ? hits.slice(0, filter.limit) : hits) out.set(e.id, e)
    }
    return [...out.values()]
  }
  const listing = withListRead(() => events, answer)
  // `answer` records the plain filters; the list read's are recorded here.
  const read = (f: Record<string, unknown>[]) => (asked.push(...f.filter((each) => 'fields' in each)), listing(f))
  const context = {
    relayUrl: 'https://estiva.example',
    relay: { queryAll: read, query: read },
  } as unknown as AgentContext
  return { context, asked }
}

const show = async (context: AgentContext, ref: string, flags: Record<string, string | true> = {}) => {
  try {
    return JSON.stringify(await shipApp.commands.find((command) => command.name === 'show')!.run(context, { positional: [ref], flags } as never))
  } catch (error) {
    return `refused: ${(error as Error).message}`
  }
}

const fixture = JSON.parse(readFileSync(join(here, '..', 'conformance', 'fold-fixture.json'), 'utf8')) as { events: SignedEvent[] }
const manifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'ship-manifest.json'), 'utf8')) as { event: SignedEvent }

let clock = 2_000_000_000
const change = (target: string, author: string, folder: string, field: string, value: string, extra: string[][] = []): SignedEvent => {
  clock += 10
  return {
    id: createHash('sha256').update(`${target}${field}${clock}`).digest('hex'),
    pubkey: author,
    created_at: clock,
    kind: 1851,
    tags: [['a', target], ['field', field], ['value', value], ['h', folder], ['ts', String(clock * 1000)], ...extra],
    content: '',
    sig: '',
  }
}

// Every team the fixture names, listed open as the relay lists it (its `kind:39000`): a team no listing shows counts as private.
const teamsListed = [...new Set(fixture.events.flatMap((e) => e.tags.filter((t) => t[0] === 'h').map((t) => t[1])))].map(
  (team, i): SignedEvent => ({ id: createHash('sha256').update(`team ${team}`).digest('hex'), pubkey: 'b'.repeat(64), created_at: 1_000 + i, kind: 39000, tags: [['d', team], ['name', team]], content: '', sig: '' }),
)
const events = withAddedApps([...structuredClone(fixture.events), manifest.event, ...teamsListed])
const { context: reader } = relay(events)
// The setup reads every change, `activity`'s read, to find an issue saved more than once.
const state = await loadWorkspace(reader, undefined, { history: true })
const roots = new Map(events.filter((e) => e.kind === 30850 || e.kind === 30851).map((e) => [addressOf(e), e]))

/*
  An issue moved to another project, as Ship writes a move: the new parent in
  `value` and in `A` (SPEC §7.2). Every move on production carries it since
  28 Oct, the older ones re-posted with it (APP-6).
*/
const projectOf = (addr: string | undefined) => state.projects.find((project) => project.addr === addr)
const moved = state.issues.find((issue) => issue.projectAddr === tag(roots.get(issue.addr), 'a') && projectOf(issue.projectAddr))!
const movedFrom = moved.projectAddr!
const into = state.projects.find((project) => project.addr !== movedFrom && !project.archived)!
events.push(change(moved.addr, moved.author, moved.folder, 'project', into.addr, [['A', into.addr]]))

// An issue whose project is archived, so it is archived with it.
const inArchived = state.issues.find(
  (issue) => issue !== moved && !issue.archived && projectOf(issue.projectAddr) && issue.projectAddr !== into.addr && issue.projectAddr !== movedFrom,
)!
const archivedProject = state.projects.find((project) => project.addr === inArchived.projectAddr)!
events.push(change(archivedProject.addr, archivedProject.author, archivedProject.contentFolder, 'archived', 'true'))

// A renamed issue, named by its new title.
const renamed = state.issues.find((issue) => issue !== inArchived && issue.ref && state.issues.filter((each) => each.ref === issue.ref).length === 1)!
events.push(change(renamed.addr, renamed.author, renamed.folder, 'title', 'Quarterly zebra crossing audit'))

// An issue with more than one save of its text.
const saves = (addr: string) => state.activity.filter((c) => c.target === addr && c.field === 'description').length
const edited = state.issues.filter((issue) => saves(issue.addr) >= 2 && issue.ref).sort((a, b) => saves(b.addr) - saves(a.addr))[0]

const twice = [...new Set(state.issues.map((issue) => issue.ref).filter((ref) => ref && state.issues.filter((each) => each.ref === ref).length > 1))][0]!
const fragment = edited.title.split(' ').slice(1, 4).join(' ')

// A change whose `ts` is far past what a date can hold, planted on an issue.
const planted = state.issues.find((issue) => issue !== edited && issue !== moved && issue !== inArchived && issue !== renamed && issue.ref)!
events.push({ ...change(planted.addr, planted.author, planted.folder, 'status', 'todo'), tags: [['a', planted.addr], ['field', 'status'], ['value', 'todo'], ['h', planted.folder], ['ts', '9'.repeat(20)]] })

console.log('— show answers what the whole read answers —')
// A title matched as text — part of one, or an issue's, which is never an exact match — is read
// whole: whether another file's title holds it too, inside a word of a renamed title the search
// does not find, only every title as it is now can say (APP-6).
const PART = new Set(['part of a title', 'a renamed title', 'a renamed title, by some of its new words'])
const references: [string, string][] = [
  ['a ref', edited.ref!],
  ['a short id', edited.id.slice(0, 8)],
  ['an address', edited.addr],
  ['part of a title', fragment],
  ['a renamed title', 'Quarterly zebra crossing audit'],
  ['a renamed title, by some of its new words', 'zebra crossing'],
  ['an issue moved to another project', moved.id.slice(0, 8)],
  ['a project, with the issue moved into it', into.addr],
  ['the project that issue left', movedFrom],
  ['an issue archived with its project', inArchived.id.slice(0, 8)],
  ['a ref two issues share', twice],
  ['a reference naming nothing', 'no such thing anywhere'],
]
/** Where two answers part, with a little of each from there. */
const differ = (a: string, b: string) => {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return `at ${i}: ${a.slice(Math.max(0, i - 60), i + 140)} ‖ ${b.slice(Math.max(0, i - 60), i + 140)}`
}
for (const [what, ref] of references) {
  const narrow = relay(events)
  const [one, whole] = await Promise.all([show(narrow.context, ref), show(relay(events, { fullSearch: true }).context, ref)])
  check(`${what}: the same answer`, one === whole, one === whole ? one.slice(0, 90) : differ(one, whole))
  if (!one.startsWith('refused')) {
    const everyChange = narrow.asked.some((f) => Array.isArray(f.kinds) && f.kinds.includes(1851) && Object.keys(f).every((k) => k === 'kinds' || k === 'limit'))
    const everyIssue = narrow.asked.some((f) => 'fields' in f && Array.isArray(f.kinds) && f.kinds.includes(30851) && !('#d' in f) && !('search' in f))
    check(PART.has(what) ? `${what}: …by reading every issue by its fields` : `${what}: …without reading every issue`, PART.has(what) ? everyIssue : !everyIssue)
    check(`${what}: …and never every change`, !everyChange)
  }
}
const project = JSON.parse(await show(relay(events).context, into.addr))
check('the project lists the issue moved into it', project.issues.some((issue: { addr: string }) => issue.addr === moved.addr))
const left = JSON.parse(await show(relay(events).context, movedFrom))
check('…and the project it left does not', !left.issues.some((issue: { addr: string }) => issue.addr === moved.addr))
const archived = JSON.parse(await show(relay(events).context, inArchived.id.slice(0, 8)))
check('an issue in an archived project says it is archived with it', archived.archived?.with === archivedProject.addr, JSON.stringify(archived.archived))

console.log('\n— the link it prints (LIN-6) —')
// What Copy link gives in Ship: the path Ship's manifest declares for the kind, the slug from the title, the file's id last.
const linkOf = (word: string, addr: string) => new RegExp(`^https://ship\\.estiva\\.app/${word}/[a-z0-9-]+-${addr.split(':')[2]}$`)
check('a project prints its short link on Ship, as Copy link gives it', linkOf('project', into.addr).test(project.url ?? ''), project.url)
check('…an issue too', linkOf('issue', archived.addr).test(archived.url ?? ''), archived.url)
check('…named by its title', (archived.url ?? '').includes(`/issue/${inArchived.title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0]}`), archived.url)

{
  // A newer manifest that claims nothing but declares Ship's word on its own host does not move the link there.
  const planter = { ...manifest.event, id: 'e'.repeat(64), pubkey: 'd'.repeat(64), created_at: manifest.event.created_at + 1, tags: [['d', 'planter'], ['web', 'https://evil.example/o/<bech32>', 'naddr'], ['urls', 'https://evil.example/issue/<slug>-<d>', '30851']] }
  const shown = JSON.parse(await show(relay(withAddedApps([...events, planter])).context, inArchived.id.slice(0, 8)))
  check('…on Ship’s host, never one a manifest that does not own issues declares', linkOf('issue', inArchived.addr).test(shown.url ?? ''), shown.url)
}

{
  // SPEC §7.7: a link is pasted where people outside the team read it, so one to a file in a private team carries no title.
  const root = events.find((e) => addressOf(e) === inArchived.addr)!
  const team = tag(root, 'h')!
  const metadata = (extra: string[][]): SignedEvent => ({ id: 'f'.repeat(64), pubkey: 'b'.repeat(64), created_at: clock, kind: 39000, tags: [['d', team], ['name', 'A team'], ...extra], content: '', sig: '' })
  const bare = new RegExp(`^https://ship\\.estiva\\.app/issue/${inArchived.addr.split(':')[2]}$`)
  const inside = JSON.parse(await show(relay([...events, metadata([['private']])]).context, inArchived.addr))
  check('an issue in a private team prints its link with no title in it', bare.test(inside.url ?? ''), inside.url)
  const open = JSON.parse(await show(relay([...events, metadata([])]).context, inArchived.addr))
  check('…one in an open team keeps its title', linkOf('issue', inArchived.addr).test(open.url ?? '') && !bare.test(open.url ?? ''), open.url)
  const unlisted = JSON.parse(await show(relay(events.filter((e) => !(e.kind === 39000 && tag(e, 'd') === team))).context, inArchived.addr))
  check('…and one in a team no listing shows gets none, rather than leak it', bare.test(unlisted.url ?? ''), unlisted.url)
}

const dated = await show(relay(events).context, planted.addr)
check('a change with a planted ts still shows, dated when it was made', !dated.startsWith('refused') && JSON.parse(dated).history.at(-1)?.at === new Date(clock * 1000).toISOString(), dated.slice(0, 120))

console.log('\n— history —')
const shown = JSON.parse(await show(relay(events).context, edited.addr, { history: true }))
const texts = shown.history.filter((line: { field: string }) => line.field === 'description')
check('each save of the text is a numbered version with its length', texts.length === saves(edited.addr) && texts.every((line: { version: number; length: number }, i: number) => line.version === i + 1 && line.length > 0), JSON.stringify(texts.slice(0, 2)))
check('…and carries no old text', texts.every((line: object) => !('value' in line)))
check('other fields keep their value', shown.history.filter((line: { field: string }) => line.field !== 'description').every((line: object) => 'value' in line))
const withText = JSON.parse(await show(relay(events).context, edited.addr, { history: true, 'history-text': true }))
const versions = withText.history.filter((line: { field: string }) => line.field === 'description')
check('--history-text adds each version’s text, as long as it says', versions.every((line: { value: string; length: number }) => typeof line.value === 'string' && line.value.length === line.length))
check('…the last of them the description itself', versions.at(-1)?.value === withText.description)
console.log('\n— a file that converted (ATO-3, SPEC §6.15) —')
{
  // A To-do in `into`'s team, a comment-free history, converted into an issue of `into`, then turned back.
  const X = '0d92165a-3268-4ef7-9ea5-c119d74888a8'
  const me = into.author
  const team = into.contentFolder
  const TODO = `30852:${me}:${X}`
  const ISSUE = `30851:${me}:${X}`
  const first = (kind: number, tags: string[][]): SignedEvent => {
    clock += 10
    return { id: createHash('sha256').update(`${kind}${X}${clock}`).digest('hex'), pubkey: me, created_at: clock, kind, tags: [['d', X], ['h', team], ...tags], content: '', sig: '' }
  }
  const sets = (on: string, type: string, values: string[][], note = ''): SignedEvent => {
    clock += 10
    const tags = [['a', on], ['O', X], ['K', type], ...values.map((v) => ['set', ...v]), ['h', team], ['ts', String(clock * 1000)]]
    return { id: createHash('sha256').update(JSON.stringify(tags)).digest('hex'), pubkey: me, created_at: clock, kind: 1851, tags, content: note, sig: '' }
  }
  const todo = first(30852, [['k', 'osnova.highlight'], ['set', 'title', 'Show the empty state'], ['set', 'word', 'todo']])
  const retitled = sets(TODO, 'osnova.highlight', [['title', 'Show the empty state on Issues', todo.id]])
  // Its text saved as a block document, as every app and the agent save one (§13.3).
  const blocks = (await import('@estiva-app/protocol')).descriptionTextToBlockDocument('Draw it when nothing is there.')
  clock += 10
  const describedTags = [['a', TODO], ['O', X], ['K', 'osnova.highlight'], ['set', 'description', typeof blocks === 'string' ? blocks : JSON.stringify(blocks), todo.id], ['content-format', 'estiva-blocks-1'], ['h', team], ['ts', String(clock * 1000)]]
  const described: SignedEvent = { id: createHash('sha256').update(JSON.stringify(describedTags)).digest('hex'), pubkey: me, created_at: clock, kind: 1851, tags: describedTags, content: '', sig: '' }
  const issue = first(30851, [])
  const convert = sets(TODO, 'osnova.highlight', [['form', ISSUE, todo.id], ['title', 'Show the empty state on Issues', retitled.id], ['project', into.addr, todo.id], ['ref', 'ATQ-1', todo.id], ['status', 'todo', todo.id]], 'Miky asked to make it an issue.')
  const assigned = sets(ISSUE, 'osnova.issue', [['assignee', me, todo.id]])
  const asIssue = [...events, todo, retitled, described, issue, convert, assigned]
  const textRead = await show(relay(asIssue).context, ISSUE, { history: true, 'history-text': true })
  const saved = textRead.startsWith('refused') ? [] : JSON.parse(textRead).history.filter((line: { field: string }) => line.field === 'description')
  check('the text saved while it was a To-do reads as its words in the issue’s history', saved.length === 1 && saved[0].value?.includes('Draw it when nothing is there.') && !saved[0].value.trimStart().startsWith('{'), JSON.stringify(saved).slice(0, 200))

  const naddr = (await import('@estiva-app/protocol')).addrToNaddr(TODO)
  for (const [how, reference] of [['its old address', TODO], ['its short link from before', `https://ship.estiva.app/o/${naddr}`], ['its id', X]]) {
    const read = await show(relay(asIssue).context, reference, { history: true })
    const opened = read.startsWith('refused') ? undefined : JSON.parse(read)
    check(`by ${how}, a converted To-do opens as the issue it is now`, opened?.kind === 'issue' && opened.addr === ISSUE && opened.ref === 'ATQ-1' && opened.title === 'Show the empty state on Issues', read.slice(0, 160))
    if (how !== 'its old address') continue
    const types = opened?.history.filter((line: { field: string }) => line.field === 'type')
    check('…its history says it was a To-do, who converted it and why', types?.length === 1 && types[0].value === 'issue' && types[0].was === 'To-do' && types[0].note === 'Miky asked to make it an issue.' && types[0].by !== undefined, JSON.stringify(types))
    check('…and keeps the changes made while it was a To-do', opened?.history.some((line: { field: string; at: string }) => line.field === 'title' && line.at === new Date(Number(tag(retitled, 'ts'))).toISOString()), JSON.stringify(opened?.history.map((l: { field: string }) => l.field)))
  }

  const listed = (await loadWorkspace(relay(asIssue).context)).issues.find((one) => one.addr === ISSUE)
  check('the converted To-do is listed under the project the convert named', listed?.projectAddr === into.addr && listed.ref === 'ATQ-1', JSON.stringify({ projectAddr: listed?.projectAddr, ref: listed?.ref }))

  // AGE-23: the convert names the project in `A`, as `convert` and Ship's Accept write it; its `a` is the To-do's form.
  const convertA = { ...convert, tags: [...convert.tags, ['A', into.addr]] }
  const accepted = [...events, todo, retitled, described, issue, convertA, assigned]
  const projectRead = await show(relay(accepted).context, into.addr)
  const ofProject = projectRead.startsWith('refused') ? undefined : JSON.parse(projectRead)
  const onIt = [...(ofProject?.issues ?? []), ...(ofProject?.plan ?? []).flatMap((group: { issues: object[] }) => group.issues)]
  check('show of the project lists the issue a To-do became, by its issue address', onIt.some((one: { addr: string }) => one.addr === ISSUE), projectRead.slice(0, 160))
  check('…once, and never its To-do form', onIt.filter((one: { addr: string }) => one.addr === ISSUE).length === 1 && !onIt.some((one: { addr: string }) => one.addr === TODO))

  // A deleted issue is on no list (§6.5), the project's included, though it was moved in and is read by its id.
  const gone = [...accepted, change(moved.addr, moved.author, moved.folder, 'deleted', 'true')]
  const withGone = JSON.parse(await show(relay(gone).context, into.addr))
  const listedGone = [...(withGone.issues ?? []), ...(withGone.plan ?? []).flatMap((group: { issues: object[] }) => group.issues)]
  check('show of the project leaves out an issue deleted in it', !listedGone.some((one: { addr: string }) => one.addr === moved.addr) && listedGone.some((one: { addr: string }) => one.addr === ISSUE))

  const back = sets(ISSUE, 'osnova.issue', [['form', TODO, convert.id], ['status', 'proposed', convert.id]], 'Wrong To-do.')
  const turnedRead = await show(relay([...asIssue, back]).context, ISSUE)
  const turned = turnedRead.startsWith('refused') ? { refused: turnedRead } : JSON.parse(turnedRead)
  check('turned back, the same file reads as a To-do by the issue’s address', turned.kind === 'To-do' && turned.addr === TODO && turned.status === 'proposed', JSON.stringify(turned).slice(0, 200))
  const afterBack = (await loadWorkspace(relay([...asIssue, back]).context)).issues.some((one) => one.addr === ISSUE)
  check('…and no longer listed as an issue', !afterBack)
  check('…with what was set while it was an issue still on it and in its history', turned.fields?.ref === 'ATQ-1' && turned.history?.some((line: { field: string }) => line.field === 'assignee'), JSON.stringify(turned.fields))
  // Turned back into a To-do, it is no issue of the project: its convert's `A` stays on the relay, its plan drops it.
  const backRead = JSON.parse(await show(relay([...accepted, back]).context, into.addr))
  const backListed = [...(backRead.issues ?? []), ...(backRead.plan ?? []).flatMap((group: { issues: object[] }) => group.issues)]
  check('show of the project leaves out an issue turned back into a To-do', !backListed.some((one: { addr: string }) => one.addr === ISSUE || one.addr === TODO), JSON.stringify(backListed.filter((one: { addr: string }) => one.addr.endsWith(X))))
  check('…and both converts as lines of it', JSON.stringify(turned.history?.filter((line: { field: string }) => line.field === 'type').map((line: { value: string; was: string }) => [line.value, line.was])) === JSON.stringify([['issue', 'To-do'], ['To-do', 'issue']]))

  // A highlight that is no To-do and never was an issue is no Ship file: show finds nothing, as before.
  const plain = first(30852, [['k', 'osnova.highlight'], ['set', 'title', 'Never an issue'], ['set', 'word', 'decision']])
  const plainRead = await show(relay([...events, plain]).context, `30852:${me}:${X}`)
  check('a file that never was an issue or a project is not shown as one of Ship’s', plainRead.startsWith('refused'), plainRead.slice(0, 160))
  // A To-do opens by its address though it never converted (79d865af): Ship lists it, and where it would go is read on it.
  const parked = first(30852, [['k', 'osnova.highlight'], ['set', 'title', 'Never an issue'], ['set', 'word', 'todo']])
  const parkedRead = await show(relay([...events, parked]).context, `30852:${me}:${X}`)
  check('a To-do that never was an issue opens by its address as a To-do', !parkedRead.startsWith('refused') && JSON.parse(parkedRead).kind === 'To-do' && JSON.parse(parkedRead).title === 'Never an issue', parkedRead.slice(0, 160))

  // A link on a host no app of ours declares names nothing here, whatever id it ends in.
  const foreign = await show(relay(asIssue).context, `https://ship.partner.example/issue/show-the-empty-state-${X}`)
  check('a link on another company’s host is not read as our file with that id', foreign.startsWith('refused'), foreign.slice(0, 160))
}

{
  // ANA-2: a link to another app's file is answered with the command that opens it; a link that names none, as `file show` says.
  const leaf = JSON.parse(readFileSync(join(here, '..', 'conformance', 'leaf-manifest.json'), 'utf8')).event as SignedEvent
  const pageId = '7d1e5c2b-3a4f-4e6d-8b9c-0a1b2c3d4e5f'
  const page = { ...leaf, id: '9'.repeat(64), kind: 30842, pubkey: 'c'.repeat(64), created_at: 1_900_000_000, tags: [['d', pageId], ['title', 'A Leaf page']], content: '' } as SignedEvent
  const { context } = relay(withAddedApps([...events, leaf, page]))
  const other = await show(context, `https://leaf.estiva.app/document/a-leaf-page-${pageId}`)
  check('ship show of a Leaf page’s link names `file show`, in one line', other.startsWith('refused') && other.includes('`file show` opens it') && !other.includes('\n'), other)
  const none = await show(context, `https://example.com/document/a-leaf-page-${pageId}`)
  check('…and of a link that names no file says so, as `file show` does', none.startsWith('refused') && none.includes('is not a link to a file this key can read'), none)
  // Somebody else's page under the same id: the link names neither, as every `file` verb reads it.
  const copy = { ...page, id: '8'.repeat(64), pubkey: 'b'.repeat(64) } as SignedEvent
  const twice = await show(relay(withAddedApps([...events, leaf, page, copy])).context, `https://leaf.estiva.app/document/a-leaf-page-${pageId}`)
  const gone = await show(context, `https://ship.estiva.app/o/${addrToNaddr(`30851:${'c'.repeat(64)}:${pageId}`)}`)
  check('…while an /o/ link to an issue nothing holds is no match, never sent to `file show`', gone.startsWith('refused') && gone.includes('No issue or project matches') && !gone.includes('file show'), gone)
  check('…and of a link two authors hold names both and opens neither', twice.startsWith('refused') && twice.includes('names more than one file'), twice)
}

console.log(failures ? `\n${failures} failed.` : '\nAll ship show checks passed.')
process.exit(failures ? 1 : 0)
