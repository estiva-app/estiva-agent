/**
 * ATO-5: Claude records a To-do (`ship journal --word todo`) and turns it into an issue (`ship convert`)
 * only when a person says so, asserted on the events that would reach the relay. Offline, over `fields-relay.ts`.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-to-do-is-a-word-of-a-highlight-and-becomes-an-issue-by-converting.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-converts-in-place-keeps-every-form-it-has-had-and-can-be-turned-back.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, type SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, finish, mine, relay, run, signed, tag } from './fields-relay'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '../conformance/ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const WHY = 'said in a Claude session, 2 Dec 2026'
const QA2 = 'c'.repeat(64)
const PROJECT_ID = 'c0ffee00-0000-4000-8000-000000000001'
const ISSUE_ID = 'beef0000-0000-4000-8000-000000000001'
const project = signed(QA1, 30850, [['d', PROJECT_ID], ['name', 'Launch plan'], ['buzz-channel', FOLDER], ['key', 'LAU']])

/** One project, LAU, with LAU-1 and LAU-2; the agent works for QA-1. */
function workspace() {
  const issue = signed(QA1, 30851, [['d', ISSUE_ID], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const second = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000002'], ['title', 'Offer letter'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-2']])
  const team = signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']])
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', QA2, 'member'], ['member', SELF, 'member']])
  const profiles = [signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' })), signed(QA2, 0, [], JSON.stringify({ name: 'QA-2' }))]
  const made = relay(withAddedApps([manifest.event, project, issue, second, team, members, ...profiles]), { search: ['osnova.project', 'osnova.issue'] })
  ;(made.context as { owner?: () => string }).owner = () => QA1
  return made
}

const sets = (e: SignedEvent | undefined) => (e?.tags ?? []).filter((t) => t[0] === 'set').map((t) => `${t[1]}=${t[2]}`)
const stageOf = (e: SignedEvent | undefined) => JSON.stringify(e?.tags.find((t) => t[0] === 'stage'))
type Line = { word: string; title: string; status: string; about: string; url?: string }
const listOf = (out: Awaited<ReturnType<typeof run>>, key: 'journal' | 'todos') => ((out.ok ? out.answer[key] : undefined) ?? []) as Line[]

async function recordTodo(context: Parameters<typeof run>[0], about: string, title: string) {
  const out = await run(context, 'journal', [], { word: 'todo', about, title, why: 'found while building ATO-5' })
  if (!out.ok) throw new Error(`setup: the To-do was not recorded: ${out.message}`)
  return out.answer
}

// Leg 1: a To-do about a project, named in the answer with a link that opens it.
{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'todo', about: 'Launch plan', title: 'Show the empty state', why: 'found while building ATO-5' })
  const ours = mine(published)
  const root = ours.find((e) => e.kind === 30852)
  const about = ours.find((e) => e.kind === 1851)
  check('a To-do is a highlight whose word is todo, with its title, in the project\'s team', out.ok && sets(root).join() === 'title=Show the empty state,word=todo' && tag(root, 'h') === FOLDER, out.ok ? JSON.stringify(root?.tags) : out.message)
  check('it is about the project, names no decider and sets no status: it reads Proposed', sets(about).join() === `about=${PROJECT_ID}` && tag(about, 'o') === PROJECT_ID && !tag(about, 'p'), JSON.stringify(about?.tags))
  check('the answer reads "To-do · written by … · Proposed"', out.ok && /^To-do · written by .+ · Proposed$/.test(String(out.answer.reads)), out.ok ? String(out.answer.reads) : '')
  check('the answer links it where Ship opens it beside the project', out.ok && out.answer.url === `https://ship.estiva.app/o/${addrToNaddr(String(out.answer.recorded))}`, out.ok ? String(out.answer.url) : '')
  const decided = await run(context, 'journal', [], { word: 'todo', about: 'Launch plan', title: 'x', why: WHY, by: QA1 })
  check('a To-do takes no --by: nobody decides one', !decided.ok && /--by names who decided/.test(decided.message), decided.ok ? 'written' : decided.message)
}

// Leg 3: `show` lists a project's To-dos beside its Journal, not in it.
{
  const { context } = workspace()
  await recordTodo(context, 'Launch plan', 'Show the empty state')
  await recordTodo(context, 'LAU-1', 'Cache the login')
  const decided = await run(context, 'journal', [], { word: 'decision', about: 'Launch plan', title: 'Ship it on Friday', why: WHY, by: QA1 })
  if (!decided.ok) throw new Error(decided.message)
  const shown = await run(context, 'show', ['Launch plan'])
  const todos = listOf(shown, 'todos')
  const journal = listOf(shown, 'journal')
  check(
    "a project's show lists its To-dos and its issues', each saying what it is about",
    todos.some((t) => t.title === 'Show the empty state' && t.about === 'Launch plan' && t.status === 'proposed') && todos.some((t) => t.title === 'Cache the login' && t.about === 'LAU-1'),
    JSON.stringify(todos),
  )
  check('its Journal stays Decisions and Updates', journal.some((e) => e.title === 'Ship it on Friday') && !journal.some((e) => e.word === 'todo'), JSON.stringify(journal.map((e) => e.title)))
  const issue = await run(context, 'show', ['LAU-1'])
  check("an issue's show lists the To-dos about it", listOf(issue, 'todos').map((t) => t.title).join() === 'Cache the login', JSON.stringify(listOf(issue, 'todos')))
}

// Legs 2 and 5: convert only when a person is named, and then into a To do issue of the project.
{
  const { context, published } = workspace()
  const todo = await recordTodo(context, 'Launch plan', 'Show the empty state')
  const address = String(todo.recorded)
  const id = address.split(':')[2]
  const before = mine(published).length

  const nobody = await run(context, 'convert', [String(todo.url)], { why: WHY })
  check('without a person named, convert is refused and says why, writing nothing', !nobody.ok && /needs --by/.test(nobody.message) && /only when a person says so/.test(nobody.message) && mine(published).length === before, nobody.ok ? 'written' : nobody.message)
  const someoneElse = await run(context, 'convert', [String(todo.url)], { why: WHY, by: QA2 })
  check('a person other than the one the agent works for is refused, writing nothing', !someoneElse.ok && /only the person you work for/.test(someoneElse.message) && mine(published).length === before, someoneElse.ok ? 'written' : someoneElse.message)
  const noWhy = await run(context, 'convert', [String(todo.url)], { by: QA1 })
  const linked = await run(context, 'convert', [address], { by: QA1, why: 'https://ship.estiva.app/project/launch-plan#c-1' })
  check('a comment link as --why is refused, writing nothing: a comment cannot stand for the person', !linked.ok && /not a link/.test(linked.message) && mine(published).length === before, linked.ok ? 'written' : linked.message)
  check('without --why, refused, writing nothing', !noWhy.ok && /needs --why/.test(noWhy.message) && mine(published).length === before, noWhy.ok ? 'written' : noWhy.message)

  const out = await run(context, 'convert', [String(todo.url)], { by: QA1, why: WHY })
  const written = mine(published).slice(before)
  const form = written.find((e) => e.kind === 30851)
  const convert = written.find((e) => e.kind === 1851)
  const issueAddr = `30851:${SELF}:${id}`
  check('the issue form is an empty first record on the To-do\'s id, in its team', JSON.stringify(form?.tags) === JSON.stringify([['d', id], ['h', FOLDER]]) && form?.content === '', JSON.stringify(form))
  check(
    'the convert is one change on the To-do setting form, title, To do with stage open, the project (with A) and the next ref',
    tag(convert, 'a') === address && tag(convert, 'O') === id && tag(convert, 'K') === 'osnova.highlight' &&
      sets(convert).join() === `form=${issueAddr},title=Show the empty state,status=todo,project=${addressOf(project)},ref=LAU-3` &&
      tag(convert, 'A') === addressOf(project) && stageOf(convert) === '["stage","status","open"]',
    JSON.stringify(convert?.tags),
  )
  check('nobody was named to work on it, so it is assigned to nobody', !sets(convert).some((s) => s.startsWith('assignee=')) && out.ok && out.answer.assignee === 'nobody', JSON.stringify(out.ok ? out.answer : out.message))
  check('its note names the person who decided, and where', convert?.content === `QA-1 asked to make it an issue: ${WHY}`, String(convert?.content))
  check('the answer says what it is now', out.ok && out.answer.converted === 'To-do → issue' && out.answer.ref === 'LAU-3' && out.answer.project === 'Launch plan' && out.answer.status === 'todo', JSON.stringify(out.ok ? out.answer : out.message))

  const shown = await run(context, 'show', [address])
  check('its old address now opens a To do issue of the project', shown.ok && shown.answer.kind === 'issue' && shown.answer.status !== undefined && JSON.stringify(shown.answer).includes('LAU-3'), shown.ok ? JSON.stringify({ kind: shown.answer.kind, ref: shown.answer.ref, status: shown.answer.status }) : shown.message)
  check('the project no longer lists it as a To-do', listOf(await run(context, 'show', ['Launch plan']), 'todos').length === 0)
  const again = await run(context, 'convert', [address], { by: QA1, why: WHY })
  check('converting an issue into an issue is refused', !again.ok && /issue already/.test(again.message), again.ok ? 'written' : again.message)

  // Leg 4: turned back, it is the To-do it was.
  const beforeBack = mine(published).length
  const back = await run(context, 'convert', ['LAU-3'], { by: QA1, why: WHY, back: true })
  const turn = mine(published).slice(beforeBack)
  check('a turn-back writes no new form, only the change', turn.length === 1 && turn[0].kind === 1851, JSON.stringify(turn.map((e) => e.kind)))
  check(
    'the turn-back is written on the issue, sets form to the To-do and its status back to Proposed',
    tag(turn[0], 'a') === issueAddr && tag(turn[0], 'K') === 'osnova.issue' && sets(turn[0]).join() === `form=${address},title=Show the empty state,status=proposed` && stageOf(turn[0]) === '["stage","status","proposed"]',
    JSON.stringify(turn[0]?.tags),
  )
  check('its note says who asked to turn it back', turn[0]?.content === `QA-1 asked to turn it back into a To-do: ${WHY}`, String(turn[0]?.content))
  check('the answer says it is a To-do again', back.ok && back.answer.converted === 'issue → To-do' && back.answer.addr === address, back.ok ? JSON.stringify(back.answer) : back.message)
  check('its link is the one journal gave it, on Ship beside its project', back.ok && back.answer.url === todo.url, back.ok ? `${back.answer.url} vs ${todo.url}` : back.message)
  check('the project lists it as a To-do again', listOf(await run(context, 'show', ['Launch plan']), 'todos').some((t) => t.title === 'Show the empty state'))

  // Converted once more: its issue form, ref and project come back; no second form, no new number.
  const beforeAgain = mine(published).length
  const once = await run(context, 'convert', [address], { by: QA1, why: WHY, assign: 'me' })
  const third = mine(published).slice(beforeAgain)
  check(
    'converted again, it returns to its issue form keeping its ref and project, assigned to whoever is named',
    third.length === 1 && sets(third[0]).join() === `form=${issueAddr},title=Show the empty state,status=todo,assignee=${SELF}` && tag(third[0], 'p') === SELF,
    JSON.stringify(third.map((e) => e.tags)),
  )
  check('the answer keeps the ref it had', once.ok && once.answer.ref === 'LAU-3', once.ok ? JSON.stringify(once.answer) : once.message)
}

// A To-do about an issue becomes an issue in that issue's project (Miky, 1 Dec); only a To-do converts.
{
  const { context, published } = workspace()
  const todo = await recordTodo(context, 'LAU-1', 'Cache the login')
  const out = await run(context, 'convert', [String(todo.recorded)], { by: QA1, why: WHY, assign: QA2 })
  const convert = mine(published).filter((e) => e.kind === 1851).pop()
  check(
    "a To-do about an issue lands in that issue's project, assigned to the person named",
    out.ok && sets(convert).includes(`project=${addressOf(project)}`) && sets(convert).includes(`assignee=${QA2}`) && tag(convert, 'p') === QA2 && out.answer.assignee === 'QA-2',
    out.ok ? JSON.stringify(convert?.tags) : out.message,
  )
  const decision = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Ship it on Friday', why: WHY, by: QA1 })
  if (!decision.ok) throw new Error(decision.message)
  const count = mine(published).length
  const refused = await run(context, 'convert', [String(decision.answer.recorded)], { by: QA1, why: WHY })
  check('a Decision does not convert: refused, nothing written', !refused.ok && /Only a To-do becomes an issue/.test(refused.message) && mine(published).length === count, refused.ok ? 'written' : refused.message)
}

// SCO-4: a To-do a person kept for Later, made an issue and turned back, is kept again, at the kept stage,
// even when the change that kept it carried no stage of its own.
{
  const { context, published, events } = workspace()
  const todo = await recordTodo(context, 'Launch plan', 'Keep the old login')
  const root = mine(published).find((e) => e.kind === 30852)!
  const ms = Date.now() - 1 // strictly before the convert below, which stamps its own time and must sort after this
  events.push({
    ...signed(QA1, 1851, [['a', String(todo.recorded)], ['O', tag(root, 'd')!], ['K', 'osnova.highlight'], ['h', FOLDER], ['ts', String(ms)], ['field', 'status'], ['value', 'open'], ['prev', root.id]]),
    created_at: Math.floor(ms / 1000),
  })
  const made = await run(context, 'convert', [String(todo.recorded)], { by: QA1, why: WHY })
  if (!made.ok) throw new Error(`setup: the To-do was not converted: ${made.message}`)
  const before = mine(published).length
  const back = await run(context, 'convert', [String(made.answer.ref)], { by: QA1, why: WHY, back: true })
  const turn = mine(published).slice(before)[0]
  check(
    'turned back, a kept To-do is Open again at stage accepted, not Proposed',
    back.ok && sets(turn).includes('status=open') && stageOf(turn) === '["stage","status","accepted"]',
    back.ok ? JSON.stringify(turn?.tags) : back.message,
  )
}

finish('convert')
