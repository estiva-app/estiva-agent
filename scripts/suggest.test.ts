/**
 * 79d865af: Claude records a To-do with where it would put it (`ship journal --word todo --suggest`), a
 * `kind:1853` beside the To-do (SPEC §6.16), and `show` prints the suggestion, its reason and what became of
 * it. Asserted on the events that would reach the relay and on what `show` answers. Offline, over
 * `fields-relay.ts`.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-suggestion-is-a-signed-statement-beside-the-item-and-an-accept-is-one-change-that-names-it.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, finish, mine, relay, run, signed, tag } from './fields-relay'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '../conformance/ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const QA2 = 'c'.repeat(64)
const OTHER_TEAM = '0f0f0f0f-0000-4000-8000-0000000000cc'
const PROJECT_ID = 'c0ffee00-0000-4000-8000-000000000001'
const project = signed(QA1, 30850, [['d', PROJECT_ID], ['name', 'Launch plan'], ['buzz-channel', FOLDER], ['key', 'LAU']])
const elsewhere = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000002'], ['name', 'Hiring'], ['buzz-channel', OTHER_TEAM], ['key', 'HIR']])
const WHY = 'found while building 79d865af'
const REASON = 'It blocks the launch, so it belongs with the launch work.'

/** One team, QA, with the project Launch plan; Hiring is in another team. QA-1 is a person, QA-2's profile says it is an agent's. */
function workspace(options: Parameters<typeof relay>[1] = {}) {
  const issue = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000001'], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const teams = [signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']]), signed(QA1, 39000, [['d', OTHER_TEAM], ['name', 'People']])]
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', QA2, 'member'], ['member', SELF, 'member']])
  const profiles = [
    signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' })),
    signed(QA2, 0, [], JSON.stringify({ name: 'Helper', bot: true })),
    signed(SELF, 0, [], JSON.stringify({ name: 'Claude', bot: true })),
  ]
  const made = relay(withAddedApps([manifest.event, project, elsewhere, issue, ...teams, members, ...profiles]), { search: ['osnova.project', 'osnova.issue'], ...options })
  ;(made.context as { owner?: () => string }).owner = () => QA1
  return made
}

const todoFlags = (more: Record<string, string>) => ({ word: 'todo', about: 'Launch plan', title: 'Show the empty state', why: WHY, ...more })
const tagsNamed = (e: SignedEvent | undefined, name: string) => (e?.tags ?? []).filter((t) => t[0] === name).map((t) => t.slice(1).join('|'))
type Line = { suggests: string; reason: string; by: string; state: string }
type Todo = { title: string; address: string; suggestions?: Line[] }
const todosOf = (out: Awaited<ReturnType<typeof run>>) => ((out.ok ? out.answer.todos : undefined) ?? []) as Todo[]
const suggestionsOf = (out: Awaited<ReturnType<typeof run>>) => ((out.ok ? out.answer.suggestions : undefined) ?? []) as Line[]

/** A person's or an agent's change on the To-do, as an app writes it: one field, following the first record, optionally answering a suggestion. */
let clock = 0
function change(by: string, todo: SignedEvent, field: string, value: string, answers?: [string, 'accepts' | 'declines']) {
  const ms = Date.now() + 1000 * ++clock
  return {
    ...signed(by, 1851, [
      ['a', addressOf(todo)], ['O', tag(todo, 'd')!], ['K', 'osnova.highlight'], ['h', FOLDER], ['ts', String(ms)],
      ['field', field], ['value', value], ['prev', todo.id],
      ...(answers ? [['e', answers[0], '', answers[1]]] : []),
    ]),
    created_at: Math.floor(ms / 1000),
  }
}

// What goes on the wire: the To-do, then one suggestion beside it.
{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], todoFlags({ suggest: 'issue', reason: REASON }))
  const ours = mine(published)
  const todo = ours.find((e) => e.kind === 30852)
  const suggestion = ours.find((e) => e.kind === 1853)
  check(
    'a suggestion names the To-do it is about, its type and its team, and says why in its content',
    out.ok && tag(suggestion, 'a') === addressOf(todo!) && tag(suggestion, 'O') === tag(todo, 'd') && tag(suggestion, 'K') === 'osnova.highlight' && tag(suggestion, 'h') === FOLDER && suggestion?.content === REASON,
    out.ok ? JSON.stringify(suggestion) : out.message,
  )
  check(
    '"Add to this project" suggests making it an issue under the project it is about, by the project\'s full address',
    tagsNamed(suggestion, 'form').join() === 'osnova.issue|' && tagsNamed(suggestion, 'A').join() === addressOf(project) && tagsNamed(suggestion, 'based').join() === 'status|' && tagsNamed(suggestion, 'set').length === 0,
    JSON.stringify(suggestion?.tags),
  )
  check('the suggestion changes nothing on the To-do: no change sets its status or its form', !ours.some((e) => e.kind === 1851 && /status|form/.test(JSON.stringify(e.tags.filter((t) => t[0] === 'set' || t[0] === 'field')))), '')
  check('the answer says where it would go and why', out.ok && out.answer.suggests === 'Add to Launch plan' && out.answer.reason === REASON, out.ok ? JSON.stringify(out.answer) : '')
}

// The other places.
{
  const { context, published } = workspace()
  const not = await run(context, 'journal', [], todoFlags({ suggest: 'not', reason: 'Nobody has asked for it.' }))
  const turnDown = mine(published).find((e) => e.kind === 1853)
  check(
    '"Not doing" suggests the status rejected, meaning dropped, and rests on the form',
    not.ok && tagsNamed(turnDown, 'set').join() === 'status|rejected|' && tagsNamed(turnDown, 'stage').join() === 'status|dropped' && tagsNamed(turnDown, 'based').join() === 'form|' && tagsNamed(turnDown, 'form').length === 0,
    not.ok ? JSON.stringify(turnDown?.tags) : not.message,
  )
  check('the answer reads "Mark Not doing"', not.ok && not.answer.suggests === 'Mark Not doing', not.ok ? String(not.answer.suggests) : '')

  const fresh = await run(context, 'journal', [], todoFlags({ title: 'Mobile layout', suggest: 'new-project', place: 'Mobile app', reason: 'It is its own stretch of work.' }))
  const starts = mine(published).filter((e) => e.kind === 1853)[1]
  check('a new project is named by its title, for whoever accepts to make', fresh.ok && tagsNamed(starts, 'new').join() === 'osnova.project|Mobile app' && tagsNamed(starts, 'A').length === 0, fresh.ok ? JSON.stringify(starts?.tags) : fresh.message)

  const later = await run(context, 'journal', [], todoFlags({ title: 'Dark mode', suggest: 'later', reason: 'Not this stage.' }))
  const keeps = mine(published).filter((e) => e.kind === 1853)[2]
  check('"Later" suggests keeping it as a To-do: the status open, meaning accepted', later.ok && tagsNamed(keeps, 'set').join() === 'status|open|' && tagsNamed(keeps, 'stage').join() === 'status|accepted', later.ok ? JSON.stringify(keeps?.tags) : later.message)
}

// Refused before anything is written.
{
  const { context, published } = workspace()
  const noReason = await run(context, 'journal', [], todoFlags({ suggest: 'issue' }))
  check('a suggestion with no reason is refused, and no To-do is recorded', !noReason.ok && /--reason/.test(noReason.message) && mine(published).length === 0, noReason.ok ? 'written' : noReason.message)
  const decision = await run(context, 'journal', [], { ...todoFlags({ suggest: 'issue', reason: REASON }), word: 'update' })
  check('a suggestion on an Update is refused, nothing recorded', !decision.ok && /--word todo/.test(decision.message) && mine(published).length === 0, decision.ok ? 'written' : decision.message)
  const unknown = await run(context, 'journal', [], todoFlags({ suggest: 'somewhere', reason: REASON }))
  check('a place the To-do cannot go is refused, nothing recorded', !unknown.ok && /issue, new-project, later or not/.test(unknown.message) && mine(published).length === 0, unknown.ok ? 'written' : unknown.message)
  const otherTeam = await run(context, 'journal', [], todoFlags({ suggest: 'issue', place: 'Hiring', reason: REASON }))
  check('a project in another team is refused, nothing recorded: making it an issue keeps its team', !otherTeam.ok && /another team/.test(otherTeam.message) && mine(published).length === 0, otherTeam.ok ? 'written' : otherTeam.message)
  ;(context as { allowedKinds?: number[] }).allowedKinds = [30852, 1851]
  const unsignable = await run(context, 'journal', [], todoFlags({ suggest: 'issue', reason: REASON }))
  check('a credential that may not sign a suggestion is told before the To-do is written', !unsignable.ok && /may not sign kind 1853/.test(unsignable.message) && mine(published).length === 0, unsignable.ok ? 'written' : unsignable.message)
}

// The relay refuses the suggestion: the To-do stands, and the answer says so in a person's words.
{
  const { context, published } = workspace({ beforePublish: (e) => (e.kind === 1853 ? { ok: false, reason: 'conflict: form follows abc' } : undefined) })
  const out = await run(context, 'journal', [], todoFlags({ suggest: 'issue', reason: REASON }))
  check(
    'a refused suggestion leaves the To-do recorded and says why in plain words',
    out.ok && mine(published).some((e) => e.kind === 30852) && !('suggests' in out.answer) && out.answer.suggestionNotRecorded === 'It was made into something else since, so nothing was suggested. The To-do is recorded without a suggestion.',
    out.ok ? JSON.stringify(out.answer) : out.message,
  )
}

// `show` prints each To-do's suggestion, its reason, and what became of it.
{
  const { context, published, events } = workspace()
  await run(context, 'journal', [], todoFlags({ title: 'Waits', suggest: 'not', reason: 'Nobody has asked for it.' }))
  await run(context, 'journal', [], todoFlags({ title: 'Taken', suggest: 'later', reason: 'Not this stage.' }))
  await run(context, 'journal', [], todoFlags({ title: 'Answered another way', suggest: 'not', reason: 'Too small to matter.' }))
  await run(context, 'journal', [], todoFlags({ title: 'An agent pressed', suggest: 'later', reason: 'After the launch.' }))
  await run(context, 'journal', [], todoFlags({ title: 'Goes to the project', suggest: 'issue', reason: REASON }))
  const todos = mine(published).filter((e) => e.kind === 30852)
  const suggestions = mine(published).filter((e) => e.kind === 1853)
  const [, taken, another, pressed] = todos

  // A key with no profile "accepts" a sixth: nothing says it is a person's, so it says nothing.
  await run(context, 'journal', [], todoFlags({ title: 'Nobody we know pressed', suggest: 'later', reason: 'After the launch.' }))
  const unknownTodo = mine(published).filter((e) => e.kind === 30852)[5]
  events.push(change('d'.repeat(64), unknownTodo, 'status', 'open', [mine(published).filter((e) => e.kind === 1853)[5].id, 'accepts']))
  // Someone suggests a seventh go to a project of another team: it cannot take it, so it is not offered.
  await run(context, 'journal', [], todoFlags({ title: 'Elsewhere' }))
  const strayTodo = mine(published).filter((e) => e.kind === 30852)[6]
  events.push(
    signed(QA2, 1853, [
      ['a', addressOf(strayTodo)], ['O', tag(strayTodo, 'd')!], ['K', 'osnova.highlight'], ['h', FOLDER], ['ts', String(Date.now())],
      ['form', 'osnova.issue', ''], ['A', addressOf(elsewhere)], ['based', 'status', ''],
    ], 'It is a hiring matter.'),
  )

  // QA-1 accepts "Later" on the second: their own change, making the suggested change and naming the suggestion.
  events.push(change(QA1, taken, 'status', 'open', [suggestions[1].id, 'accepts']))
  // QA-1 answers the third differently, through no suggestion.
  events.push(change(QA1, another, 'status', 'open'))
  // An agent "accepts" the fourth: in our workspace only a person answers, so it says nothing.
  const fake = change(QA2, pressed, 'status', 'open', [suggestions[3].id, 'accepts'])
  events.push(fake)

  const shown = await run(context, 'show', ['Launch plan'])
  const by = new Map(todosOf(shown).map((todo) => [todo.title, todo.suggestions?.[0]]))
  check(
    'a To-do nobody answered shows where it would go, why, who suggested it, and that it waits',
    by.get('Waits')?.suggests === 'Mark Not doing' && by.get('Waits')?.reason === 'Nobody has asked for it.' && by.get('Waits')?.by === 'Claude' && by.get('Waits')?.state === 'waiting',
    shown.ok ? JSON.stringify(by.get('Waits')) : shown.message,
  )
  check('a suggestion of a project names the project by its title', by.get('Goes to the project')?.suggests === 'Add to Launch plan' && by.get('Goes to the project')?.state === 'waiting', JSON.stringify(by.get('Goes to the project')))
  check('a suggestion a person accepted reads accepted by them, with the day', /^accepted by QA-1, \d+ \w+ \d{4}$/.test(String(by.get('Taken')?.state)), JSON.stringify(by.get('Taken')))
  check('a To-do answered another way no longer offers its suggestion', /^no longer offered/.test(String(by.get('Answered another way')?.state)), JSON.stringify(by.get('Answered another way')))
  check('an accept by a key with no profile counts for nothing', !/accepted/.test(String(by.get('Nobody we know pressed')?.state)) && by.get('Nobody we know pressed') !== undefined, JSON.stringify(by.get('Nobody we know pressed')))
  check('a suggestion naming a project of another team is no longer offered', /^no longer offered/.test(String(by.get('Elsewhere')?.state)), JSON.stringify(by.get('Elsewhere')))
  check('an agent\'s accept counts for nothing: the suggestion does not read accepted', !/accepted/.test(String(by.get('An agent pressed')?.state)), JSON.stringify(by.get('An agent pressed')))

  // QA-1 turns the first down by accepting "Not doing": it leaves the open To-dos, and still opens by its address.
  events.push(change(QA1, todos[0], 'status', 'rejected', [suggestions[0].id, 'accepts']))
  const after = await run(context, 'show', ['Launch plan'])
  check('a turned-down To-do leaves the project\'s open To-dos', after.ok && !todosOf(after).some((todo) => todo.title === 'Waits'), JSON.stringify(todosOf(after).map((t) => t.title)))
  const opened = await run(context, 'show', [addressOf(todos[0])])
  check(
    'opened by its address, a To-do shows its suggestion and who accepted it',
    opened.ok && suggestionsOf(opened)[0]?.suggests === 'Mark Not doing' && /^accepted by QA-1, /.test(String(suggestionsOf(opened)[0]?.state)),
    opened.ok ? JSON.stringify(opened.answer.suggestions) : opened.message,
  )
}

// ISSU-6: a suggestion into one of the project's milestones, 1. Build and 2. Ship.
{
  const { context, published, events } = workspace()
  const listed = (id: string, name: string) =>
    signed(QA1, 1851, [
      ['a', addressOf(project)], ['O', PROJECT_ID], ['K', 'osnova.project'], ['h', FOLDER],
      ['set', `milestones:${id}`, 'true', project.id], ['set', `milestone-name:${id}`, name, project.id],
    ])
  events.push(listed('m-build', 'Build'), listed('m-ship', 'Ship'))

  const out = await run(context, 'journal', [], todoFlags({ title: 'Into Ship', suggest: 'issue', milestone: '2', reason: REASON }))
  const suggestion = mine(published).find((e) => e.kind === 1853)
  check(
    '--milestone sets the milestone beside the convert into the project, by its id',
    out.ok && tagsNamed(suggestion, 'set').join() === 'milestone|m-ship|' && tagsNamed(suggestion, 'form').join() === 'osnova.issue|' && tagsNamed(suggestion, 'A').join() === addressOf(project),
    out.ok ? JSON.stringify(suggestion?.tags) : out.message,
  )
  check('the answer names the milestone by its place in the plan', out.ok && out.answer.suggests === 'Add to Launch plan, 2. Ship', out.ok ? String(out.answer.suggests) : '')

  const before = mine(published).length
  const missing = await run(context, 'journal', [], todoFlags({ title: 'Nowhere', suggest: 'issue', milestone: 'Polish', reason: REASON }))
  check('a milestone the project does not list is refused with the ones it has, and nothing is recorded', !missing.ok && /Build/.test(missing.message) && /Nothing was recorded\.$/.test(missing.message) && mine(published).length === before, missing.ok ? 'written' : missing.message)
  const later = await run(context, 'journal', [], todoFlags({ title: 'Later with a milestone', suggest: 'later', milestone: '1', reason: REASON }))
  check('--milestone with anything but --suggest issue is refused, nothing recorded', !later.ok && /--suggest issue/.test(later.message) && mine(published).length === before, later.ok ? 'written' : later.message)

  const shown = await run(context, 'show', ['Launch plan'])
  const line = todosOf(shown).find((todo) => todo.title === 'Into Ship')?.suggestions?.[0]
  check('show names the milestone, and the suggestion waits', line?.suggests === 'Add to Launch plan, 2. Ship' && line?.state === 'waiting', JSON.stringify(line))

  // The milestone is removed: the suggestion is no longer offered while it is off the list.
  events.push(signed(QA1, 1851, [['a', addressOf(project)], ['O', PROJECT_ID], ['K', 'osnova.project'], ['h', FOLDER], ['field', 'milestones:m-ship'], ['value', 'false'], ['prev', events.at(-1)!.id]]))
  const removed = todosOf(await run(context, 'show', ['Launch plan'])).find((todo) => todo.title === 'Into Ship')?.suggestions?.[0]
  check('once its milestone is removed, the suggestion is not offered while it is off the list, and says it comes back', /^not offered: its milestone was removed since; offered again if it is put back$/.test(String(removed?.state)) && removed?.suggests === 'Add to Launch plan, into a milestone removed since', JSON.stringify(removed))
}

// SCO-4: a To-do a person kept for Later stays among the project's To-dos, marked kept; one kept and then done leaves them.
{
  const { context, published, events } = workspace()
  await run(context, 'journal', [], todoFlags({ title: 'Kept for Later' }))
  await run(context, 'journal', [], todoFlags({ title: 'Kept, then done' }))
  await run(context, 'journal', [], todoFlags({ title: 'Nobody has looked' }))
  await run(context, 'journal', [], todoFlags({ title: 'An agent kept it' }))
  await run(context, 'journal', [], todoFlags({ title: 'An agent marked it done' }))
  const [kept, done, , agentKept, agentDone] = mine(published).filter((e) => e.kind === 30852)
  events.push(change(QA1, kept, 'status', 'open'))
  events.push(change(QA1, done, 'status', 'open'))
  events.push(change(QA1, done, 'status', 'resolved'))
  // QA2's profile says `bot`: in our workspace only a person answers a To-do.
  events.push(change(QA2, agentKept, 'status', 'open'))
  events.push(change(QA2, agentDone, 'status', 'resolved'))
  const shown = todosOf(await run(context, 'show', ['Launch plan'])) as (Todo & { status: string; kept?: string })[]
  const by = new Map(shown.map((todo) => [todo.title, todo]))
  check('a To-do kept for Later is listed as open and marked kept, so a kickoff does not ask it again', by.get('Kept for Later')?.status === 'open' && /^for Later/.test(String(by.get('Kept for Later')?.kept)), JSON.stringify(by.get('Kept for Later')))
  check('a To-do nobody has answered is listed and not marked kept', by.get('Nobody has looked')?.status === 'proposed' && by.get('Nobody has looked')?.kept === undefined, JSON.stringify(by.get('Nobody has looked')))
  check('a kept To-do that was then done (Resolved) leaves the To-dos', !by.has('Kept, then done'), JSON.stringify([...by.keys()]))
  check('an agent\'s Open does not mark a To-do kept: it still waits for a person', by.get('An agent kept it')?.status === 'open' && by.get('An agent kept it')?.kept === undefined, JSON.stringify(by.get('An agent kept it')))
  check('an agent\'s Resolved does not take a To-do out of the list', by.has('An agent marked it done'), JSON.stringify([...by.keys()]))
}

finish('suggest')
