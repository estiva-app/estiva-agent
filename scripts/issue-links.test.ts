/**
 * Ship's per-issue writes take an issue's link wherever they take its address
 * (ANA-7), as `ship show` and `ship comment` do since ANA-2: `set-status`,
 * `assign`, `edit-issue` and `journal --about` (which takes a project's link
 * too), by Ship's `/issue/<slug>-<d>` link and by an `/o/<naddr>` link. A link
 * to another app's file, to a project where an issue is asked for, or to
 * nothing is refused in one line, with nothing published.
 *
 * Offline, over the in-memory relay in `fields-relay.ts`, holding the
 * manifests Ship and Leaf published. Asserted on the signed events that reach
 * it and the refusals.
 */
import { withAddedApps } from './added-apps'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, type SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, fieldChange, finish, mine, relay, run, signed, tag } from './fields-relay'

const here = dirname(fileURLToPath(import.meta.url))
const manifestOf = (name: string) => (JSON.parse(readFileSync(join(here, '..', 'conformance', `${name}-manifest.json`), 'utf8')) as { event: SignedEvent }).event

const ISSUE_ID = 'beef0000-0000-4000-8000-000000000001'
const PROJECT_ID = 'c0ffee00-0000-4000-8000-000000000001'
const PAGE_ID = '7d1e5c2b-3a4f-4e6d-8b9c-0a1b2c3d4e5f'

function workspace() {
  const project = signed(QA1, 30850, [['d', PROJECT_ID], ['name', 'Launch plan'], ['buzz-channel', FOLDER]])
  const root = signed(QA1, 30851, [['d', ISSUE_ID], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const status = fieldChange(QA1, addressOf(root), 'status', 'todo', root.id)
  const page = signed(QA1, 30842, [['d', PAGE_ID], ['title', 'A Leaf page'], ['h', FOLDER]])
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', SELF, 'member']])
  const team = signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']])
  const made = relay(withAddedApps([manifestOf('ship'), manifestOf('leaf'), project, root, status, page, members, team]), { search: ['osnova.project', 'osnova.issue'] })
  ;(made.context as { owner?: () => string | undefined }).owner = () => QA1
  return { ...made, issue: addressOf(root), project: addressOf(project) }
}

const { issue: ISSUE } = workspace()
const SHIP_LINK = `https://ship.estiva.app/issue/login-is-slow-${ISSUE_ID}`
const O_LINK = `https://ship.estiva.app/o/${addrToNaddr(ISSUE)}`
const LEAF_LINK = `https://leaf.estiva.app/document/a-leaf-page-${PAGE_ID}`
const NOWHERE = `https://example.com/issue/login-is-slow-${ISSUE_ID}`

// — Each write, by each kind of link, lands on the issue the link names —
for (const [command, rest, flags, field, value] of [
  ['set-status', ['in_progress'], {}, 'status', 'in_progress'],
  ['assign', ['me'], {}, 'assignee', SELF],
  ['edit-issue', [], { title: 'Login is slow on Safari' }, 'title', 'Login is slow on Safari'],
] as const) {
  for (const [how, link] of [['its Ship link', SHIP_LINK], ['its /o/ link', O_LINK]]) {
    const { context, published } = workspace()
    const answer = await run(context, command, [link, ...rest], { ...flags })
    const saved = mine(published).find((e) => tag(e, 'field') === field)
    check(`${command} by ${how} changes that issue's ${field}`, answer.ok && tag(saved, 'a') === ISSUE && tag(saved, 'value') === value, answer.ok ? JSON.stringify(saved?.tags) : answer.message)
  }
}

// — An issue that began as a To-do takes the To-do's old /o/ link, as `show` opens it (§6.15) —
{
  const { context, published } = workspace()
  const todoLink = `https://ship.estiva.app/o/${addrToNaddr(`30852:${QA1}:${ISSUE_ID}`)}`
  const answer = await run(context, 'set-status', [todoLink, 'in_progress'])
  const saved = mine(published).find((e) => tag(e, 'field') === 'status')
  check('set-status by the old link of the To-do it was changes the issue', answer.ok && tag(saved, 'a') === ISSUE && tag(saved, 'value') === 'in_progress', answer.ok ? JSON.stringify(saved?.tags) : answer.message)
}

// — journal --about takes an issue's link, and a project's —
for (const [what, link, id] of [
  ['an issue', SHIP_LINK, ISSUE_ID],
  ['a project', `https://ship.estiva.app/project/launch-plan-${PROJECT_ID}`, PROJECT_ID],
]) {
  const { context, published } = workspace()
  const answer = await run(context, 'journal', [], { word: 'update', about: link, title: 'Merged and checked', why: 'merged in estiva-agent#1, checked on production' })
  const about = mine(published).flatMap((e) => e.tags).find((t) => t[0] === 'set' && t[1] === 'about')?.[2]
  check(`journal --about ${what}'s link is about that ${what.split(' ')[1]}`, answer.ok && about === id, answer.ok ? String(about) : answer.message)
}

// — A link that names no issue is refused in one line, and nothing is published —
for (const [why, link, says] of [
  ['another app’s file', LEAF_LINK, '`file show` opens it'],
  ['a project', `https://ship.estiva.app/project/launch-plan-${PROJECT_ID}`, 'names a project, not an issue'],
  ['nothing this key can read', NOWHERE, 'is not a link to a file this key can read'],
]) {
  const { context, published } = workspace()
  const answer = await run(context, 'set-status', [link, 'done'])
  check(`set-status by a link to ${why} is refused in one line`, !answer.ok && answer.message.includes(says) && !answer.message.includes('\n'), answer.ok ? 'written' : answer.message)
  check('…and publishes nothing', mine(published).length === 0, `${mine(published).length} published`)
}
{
  const { context, published } = workspace()
  const answer = await run(context, 'journal', [], { word: 'update', about: LEAF_LINK, title: 'Merged', why: 'merged' })
  check('journal --about a Leaf page’s link is refused, nothing recorded', !answer.ok && answer.message.includes('not an issue or a project') && mine(published).length === 0, answer.ok ? 'recorded' : answer.message)
}

finish('issue link')
