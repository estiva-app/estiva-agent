/**
 * A project's plan and an issue's milestone from the command line (ISSU-2).
 *
 * `show <project>` prints its milestones in order, each with its issues (open
 * first, in the order put in, closed after), then No milestone, and a project
 * with none still lists its issues flat; `show <issue>` names its milestone.
 * `create-issue --milestone` and `edit-issue --milestone` each sign one
 * `milestone` change; a move to another project empties or sets it in the
 * same change as the move; `add-`, `edit-` and `remove-milestone` each sign
 * one change; a milestone the project lacks is refused with the list it has,
 * nothing published.
 *
 * Offline, over the in-memory relay in `fields-relay.ts`, holding the manifest
 * Ship published, the milestones written by QA-1 with interop's planners as
 * Ship will write them. Asserted on the signed events and the answers.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-milestone-is-a-property-of-its-project-and-an-issue-names-the-one-it-is-in.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fieldsSetBy } from '@estiva-app/interop'
import type { SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, addressOf, check, fieldChange, finish, mine, relay, run, signed, tag } from './fields-relay'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'ship-manifest.json'), 'utf8')) as { event: SignedEvent }

const sets = (event: SignedEvent | undefined) => (event ? fieldsSetBy(event) : [])

/**
 * A milestone as TYPES `osnova.project` writes one, by hand so the fixture
 * reads on any code: one change listing it and naming it, each field's first
 * change following the project's first record.
 */
const milestoneOn = (project: SignedEvent, id: string, name: string) =>
  signed(QA1, 1851, [
    ['a', addressOf(project)], ['O', tag(project, 'd')!], ['K', 'osnova.project'], ['h', FOLDER],
    ['set', `milestones:${id}`, 'true', project.id], ['set', `milestone-name:${id}`, name, project.id],
  ])

/**
 * "Launch plan" with milestones 1. Build and 2. Ship; LAU-1 open and LAU-3
 * done in Build (LAU-3 put in first), LAU-2 in none; "Other plan" with one
 * milestone, Polish; "Flat plan" with none and one issue.
 */
function workspace() {
  const events: SignedEvent[] = withAddedApps([manifest.event])
  const project = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000001'], ['name', 'Launch plan'], ['buzz-channel', FOLDER]])
  const other = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000002'], ['name', 'Other plan'], ['buzz-channel', FOLDER]])
  const flat = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000003'], ['name', 'Flat plan'], ['buzz-channel', FOLDER]])
  events.push(project, other, flat)
  const add = (holder: SignedEvent, id: string, name: string) => {
    events.push(milestoneOn(holder, id, name))
    return id
  }
  const build = add(project, 'build0000001', 'Build')
  const ship = add(project, 'ship00000002', 'Ship')
  const polish = add(other, 'polish000003', 'Polish')
  const issue = (n: number, title: string, under = project) => {
    const root = signed(QA1, 30851, [['d', `beef0000-0000-4000-8000-00000000000${n}`], ['title', title], ['h', FOLDER], ['a', addressOf(under)], ['ref', `LAU-${n}`]])
    events.push(root, fieldChange(QA1, addressOf(root), 'status', 'todo', root.id))
    return root
  }
  const into = (root: SignedEvent, id: string) => events.push(fieldChange(QA1, addressOf(root), 'milestone', id, root.id))
  const lau3 = issue(3, 'Write the tests')
  into(lau3, build)
  const lau1 = issue(1, 'Login is slow')
  into(lau1, build)
  const lau2 = issue(2, 'Filed with no milestone')
  // Filed before LAU-1 and put into Build after it: the plan lists by when each was put in, not when filed.
  const lau6 = issue(6, 'Put in after LAU-1')
  into(lau6, build)
  const done = events.filter((e) => tag(e, 'a') === addressOf(lau3) && tag(e, 'field') === 'status').at(-1)!
  events.push(signed(QA1, 1851, [['a', addressOf(lau3)], ['O', tag(lau3, 'd')!], ['field', 'status'], ['value', 'done'], ['stage', 'status', 'done'], ['h', FOLDER], ['prev', done.id]]))
  const lone = issue(4, 'In a flat project', flat)
  // An open issue in Ship, archived: off every list, so off the plan too.
  const lau5 = issue(5, 'Archived while open')
  into(lau5, ship)
  events.push(fieldChange(QA1, addressOf(lau5), 'archived', 'true', lau5.id))
  const setup = relay(events, { search: ['osnova.project', 'osnova.issue'] })
  return { ...setup, project, other, flat, build, ship, polish, lau1, lau2, lau3, lone }
}

// — show: a project's plan, and an issue's milestone —
{
  const { context, project, lau1 } = workspace()
  const shown = await run(context, 'show', [addressOf(project)])
  const plan = (shown.ok ? shown.answer.plan : undefined) as { milestone: string; state?: string; progress?: string; issues: { ref: string }[] }[] | undefined
  check('show prints the plan: each milestone in order, then No milestone', JSON.stringify(plan?.map((group) => group.milestone)) === JSON.stringify(['1. Build', '2. Ship', 'No milestone']), shown.ok ? JSON.stringify(plan?.map((g) => g.milestone)) : shown.message)
  check('inside a milestone open issues come first in the order they were put in, then closed ones', JSON.stringify(plan?.[0].issues.map((i) => i.ref)) === JSON.stringify(['LAU-1', 'LAU-6', 'LAU-3']), JSON.stringify(plan?.[0].issues.map((i) => i.ref)))
  check('the first milestone with open work is the one being built, with how far it is', plan?.[0].state === 'being built' && plan?.[0].progress === '1 of 3 done', JSON.stringify(plan?.[0]))
  check('an archived issue is off the plan and counts nowhere', plan?.[1].progress === '0 of 0 done' && plan?.[1].state === undefined && !JSON.stringify(plan).includes('LAU-5'), JSON.stringify(plan?.[1]))
  check('the issue in none is under No milestone', JSON.stringify(plan?.[2].issues.map((i) => i.ref)) === JSON.stringify(['LAU-2']), JSON.stringify(plan?.[2]))
  check('a project with milestones prints the plan in place of the flat list', shown.ok && !('issues' in shown.answer), shown.ok ? Object.keys(shown.answer).join(',') : '')
  const issue = await run(context, 'show', [addressOf(lau1)])
  check('show of an issue names its milestone', issue.ok && issue.answer.milestone === '1. Build', issue.ok ? String(issue.answer.milestone) : issue.message)
}
{
  const { context, flat } = workspace()
  const shown = await run(context, 'show', [addressOf(flat)])
  check('a project with no milestones lists its issues flat, with no plan', shown.ok && !('plan' in shown.answer) && (shown.answer.issues as unknown[]).length === 1, shown.ok ? Object.keys(shown.answer).join(',') : shown.message)
}

// — create-issue --milestone: one milestone change after the record —
{
  const { context, published, project, ship } = workspace()
  const created = await run(context, 'create-issue', [], { project: addressOf(project), title: 'Release notes', milestone: '2' })
  const record = mine(published).find((e) => e.kind === 30851)
  const set = mine(published).filter((e) => sets(e).some((s) => s.field === 'milestone'))
  check('create-issue --milestone signs one change setting the milestone, after the record', set.length === 1 && tag(set[0], 'value') === ship && tag(set[0], 'prev') === record?.id && tag(set[0], 'h') === FOLDER, created.ok ? JSON.stringify(set.map((e) => e.tags)) : created.message)
  check('and says which milestone it is in', created.ok && (created.answer.created as { milestone?: string }).milestone === '2. Ship', created.ok ? JSON.stringify(created.answer.created) : '')
}
{
  const { context, published, project } = workspace()
  const created = await run(context, 'create-issue', [], { project: addressOf(project), title: 'Release notes', milestone: 'Launch' })
  check('a milestone the project lacks is refused with the list it has, nothing published', !created.ok && /no milestone “Launch”\. It has: 1\. Build, 2\. Ship\./.test(created.message) && mine(published).length === 0, created.ok ? 'it was created' : created.message)
}
{
  const { context, published, project, events } = workspace()
  events.push(milestoneOn(project, 'q30000000003', 'Q3'))
  const created = await run(context, 'create-issue', [], { project: addressOf(project), title: 'Release notes', milestone: '4' })
  check('a number past the plan is refused, never matched to a name holding that digit', !created.ok && /no milestone “4”\. It has: 1\. Build, 2\. Ship, 3\. Q3\./.test(created.message) && mine(published).length === 0, created.ok ? JSON.stringify(created.answer.created) : created.message)
}

// — edit-issue --milestone: by name, by number, none —
{
  const { context, published, lau1, ship, events } = workspace()
  const before = events.filter((e) => tag(e, 'a') === addressOf(lau1) && sets(e).some((s) => s.field === 'milestone')).at(-1)!
  const moved = await run(context, 'edit-issue', [addressOf(lau1)], { milestone: 'Ship' })
  const change = mine(published)
  check('edit-issue --milestone signs one change, following the milestone it replaces', change.length === 1 && tag(change[0], 'field') === 'milestone' && tag(change[0], 'value') === ship && tag(change[0], 'prev') === before.id, moved.ok ? JSON.stringify(change.map((e) => e.tags)) : moved.message)
  const out = await run(context, 'edit-issue', [addressOf(lau1)], { milestone: 'none' })
  check('--milestone none empties it', out.ok && tag(mine(published)[1], 'value') === '', out.ok ? JSON.stringify(mine(published)[1]?.tags) : out.message)
  const shown = await run(context, 'show', [addressOf(lau1)])
  check('and the issue then reads as in none', shown.ok && shown.answer.milestone === undefined, shown.ok ? String(shown.answer.milestone) : shown.message)
}
{
  const { context, published, lone } = workspace()
  const answer = await run(context, 'edit-issue', [addressOf(lone)], { milestone: '1' })
  check('--milestone on a project with none is refused, nothing published', !answer.ok && /has no milestones/.test(answer.message) && mine(published).length === 0, answer.ok ? 'it was written' : answer.message)
}

// — A move to another project empties the milestone, or sets the new one's, in the same change —
{
  const { context, published, lau1, other } = workspace()
  const answer = await run(context, 'edit-issue', [addressOf(lau1)], { project: addressOf(other) })
  const changes = mine(published)
  const fields = sets(changes[0])
  check('a move signs one change setting project and emptying milestone', changes.length === 1 && fields.some((s) => s.field === 'project' && s.value === addressOf(other)) && fields.some((s) => s.field === 'milestone' && s.value === ''), answer.ok ? JSON.stringify(changes.map((e) => e.tags)) : answer.message)
  check('it still names its new parent in A', tag(changes[0], 'A') === addressOf(other), JSON.stringify(changes[0]?.tags))
}
{
  const { context, published, lau1, other, polish } = workspace()
  const answer = await run(context, 'edit-issue', [addressOf(lau1)], { project: addressOf(other), milestone: 'Polish' })
  const fields = sets(mine(published)[0])
  check('--project with --milestone sets the new project\'s milestone in the move', mine(published).length === 1 && fields.some((s) => s.field === 'milestone' && s.value === polish), answer.ok ? JSON.stringify(fields) : answer.message)
}
{
  const { context, published, lau1, other } = workspace()
  const answer = await run(context, 'edit-issue', [addressOf(lau1)], { project: addressOf(other), milestone: 'Build' })
  check('a milestone only the old project has is refused on a move, nothing published', !answer.ok && /It has: 1\. Polish\./.test(answer.message) && mine(published).length === 0, answer.ok ? 'it moved' : answer.message)
}

// — The milestone commands: one change each —
{
  const { context, published, project } = workspace()
  const added = await run(context, 'add-milestone', [addressOf(project)], { name: 'Launch', note: 'People can sign up.' })
  const change = mine(published)
  const fields = sets(change[0]).map((s) => s.field.split(':')[0])
  check('add-milestone signs one change listing it with its name and note', change.length === 1 && JSON.stringify(fields.sort()) === JSON.stringify(['milestone-name', 'milestone-note', 'milestones']), added.ok ? JSON.stringify(change.map((e) => e.tags)) : added.message)
  check('and answers the plan with it last', added.ok && JSON.stringify(added.answer.milestones) === JSON.stringify(['1. Build', '2. Ship', '3. Launch — People can sign up.']), added.ok ? JSON.stringify(added.answer.milestones) : '')
  const first = await run(context, 'add-milestone', [addressOf(project)], { name: 'Design', first: true })
  check('--first places a new one first, in the same change', first.ok && mine(published).length === 2 && (first.answer.milestones as string[])[0] === '1. Design', first.ok ? JSON.stringify(first.answer.milestones) : first.message)
  const twice = await run(context, 'add-milestone', [addressOf(project)], { name: 'build' })
  check('a name the project already has is refused', !twice.ok && /already has a milestone/.test(twice.message) && mine(published).length === 2, twice.ok ? 'added' : twice.message)
}
{
  const { context, published, project, build } = workspace()
  const renamed = await run(context, 'edit-milestone', [addressOf(project), '1'], { name: 'Rebuild' })
  check('edit-milestone --name signs one milestone-name change', renamed.ok && mine(published).length === 1 && tag(mine(published)[0], 'field') === `milestone-name:${build}` && tag(mine(published)[0], 'value') === 'Rebuild', renamed.ok ? JSON.stringify(mine(published)[0]?.tags) : renamed.message)
  const moved = await run(context, 'edit-milestone', [addressOf(project), 'Rebuild'], { after: 'Ship' })
  check('--after moves it, and the plan renumbers', moved.ok && JSON.stringify(moved.answer.milestones) === JSON.stringify(['1. Ship', '2. Rebuild']), moved.ok ? JSON.stringify(moved.answer.milestones) : moved.message)
  const unknown = await run(context, 'edit-milestone', [addressOf(project), 'Launch'], { name: 'x' })
  check('a milestone the project lacks is refused with its list', !unknown.ok && /It has: 1\. Ship, 2\. Rebuild\./.test(unknown.message), unknown.ok ? 'edited' : unknown.message)
}
{
  const { context, published, project, build, lau1 } = workspace()
  const removed = await run(context, 'remove-milestone', [addressOf(project), 'Build'])
  const change = mine(published)
  // Since interop 0.135.0 (ISSU-9) the change also writes its place, so a restore puts it back where it was.
  const sets = (e: { tags: string[][] }) => Object.fromEntries(e.tags.filter((t) => t[0] === 'set').map((t) => [t[1], t[2]]))
  check('remove-milestone signs one change taking it off the list, with its place', change.length === 1 && sets(change[0])[`milestones:${build}`] === 'false' && `milestone-order:${build}` in sets(change[0]),removed.ok ? JSON.stringify(change.map((e) => e.tags)) : removed.message)
  check('and says its issues moved to No milestone', removed.ok && /Its 3 issues moved to No milestone/.test(String(removed.answer.note)), removed.ok ? String(removed.answer.note) : '')
  const shown = await run(context, 'show', [addressOf(lau1)])
  check('its issue then reads as in none', shown.ok && shown.answer.milestone === undefined, shown.ok ? String(shown.answer.milestone) : shown.message)
  const restored = await run(context, 'remove-milestone', [addressOf(project), 'Build'], { restore: true })
  check('--restore puts it back first, where it was, with its issues', restored.ok && sets(mine(published)[1])[`milestones:${build}`] === 'true' && String(restored.answer.milestones) === '1. Build,2. Ship' && /Its 3 issues/.test(String(restored.answer.note)),restored.ok ? JSON.stringify(restored.answer) : restored.message)
  const again = await run(context, 'show', [addressOf(lau1)])
  check('and its issue is in it again', again.ok && String(again.answer.milestone).endsWith('Build'), again.ok ? String(again.answer.milestone) : again.message)
}

finish('milestones')
