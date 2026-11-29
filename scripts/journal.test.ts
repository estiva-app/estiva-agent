/**
 * `ship journal` (THE-29): a Decision or an Update recorded on a project's Journal,
 * asserted on the events that would reach the relay. Offline, over `fields-relay.ts`.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-highlight-is-one-type-and-its-word-is-a-field.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, finish, mine, relay, run, signed, tag } from './fields-relay'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '../conformance/ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const PRIVATE = '0f0f0f0f-0000-4000-8000-0000000000aa'
const WHY = 'said in a Claude session, 29 Nov'

function workspace() {
  const project = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000001'], ['name', 'Launch plan'], ['buzz-channel', FOLDER]])
  const issue = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000001'], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const open = signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']])
  const closed = signed(QA1, 39000, [['d', PRIVATE], ['name', 'QA private'], ['private']])
  const roster = signed(QA1, 39002, [['d', PRIVATE], ['p', QA1]])
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', SELF, 'member']])
  const profile = signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' }))
  return relay([manifest.event, project, issue, open, closed, roster, members, profile], { search: ['osnova.project', 'osnova.issue'] })
}

const sets = (e: SignedEvent | undefined) => (e?.tags ?? []).filter((t) => t[0] === 'set').map((t) => `${t[1]}=${t[2]}`)
const entryOf = (published: SignedEvent[]) => {
  const ours = mine(published)
  const root = ours.find((e) => e.kind === 30852)
  const changes = ours.filter((e) => e.kind === 1851)
  return { root, text: changes.find((e) => tag(e, 'field') === 'description'), fields: changes.find((e) => sets(e).some((s) => s.startsWith('about='))) }
}
const issueId = 'beef0000-0000-4000-8000-000000000001'

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Ship it on Friday', why: WHY, text: 'Miky: "Friday."', by: QA1 })
  const { root, text, fields } = entryOf(published)
  check('a decision a person gave is recorded', out.ok, out.ok ? '' : out.message)
  check('its first record is a highlight in the issue\'s team with only its title and word', tag(root, 'k') === 'osnova.highlight' && tag(root, 'h') === FOLDER && sets(root).join() === 'title=Ship it on Friday,word=decision' && !tag(root, 'o') && !tag(root, 'p'), JSON.stringify(root?.tags))
  check('its text is a change whose note is the why', text?.content === WHY && tag(text, 'K') === 'osnova.highlight', JSON.stringify(text))
  check(
    'about, decider and status land in one change, with o, p, the accepted stage and the why',
    sets(fields).join() === `about=${issueId},decider=${QA1},status=accepted` && tag(fields, 'o') === issueId && tag(fields, 'p') === QA1 &&
      JSON.stringify(fields?.tags.find((t) => t[0] === 'stage')) === '["stage","status","accepted"]' && fields?.content === WHY,
    JSON.stringify(fields?.tags),
  )
  check('it reads "Decided by QA-1 · written by" the agent, accepted', out.ok && String(out.answer.reads).startsWith('Decision · Decided by QA-1 · written by ') && String(out.answer.reads).endsWith('Accepted'), out.ok ? String(out.answer.reads) : '')
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Write the three fields in one change', why: 'my call while building, 29 Nov' })
  const { fields } = entryOf(published)
  check('a call the agent made itself names the agent as decider and sets no status: Proposed', out.ok && sets(fields).join() === `about=${issueId},decider=${SELF}` && String(out.answer.reads).endsWith('Proposed'), JSON.stringify(fields?.tags))
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'Merged and checked', why: 'merged in estiva-agent#1, checked on production' })
  const { fields } = entryOf(published)
  check('an Update lands accepted, with no decider', out.ok && sets(fields).join() === `about=${issueId},status=accepted` && !tag(fields, 'p'), JSON.stringify(fields?.tags))
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the private team', why: WHY, from: 'QA private' })
  check('words from a private team going into an open one are not recorded, and the answer says who more reads it', !out.ok && /everyone in the company/.test(out.message) && /--wider-ok/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
  const again = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the private team', why: WHY, from: 'QA private', 'wider-ok': true })
  check('told to go ahead, it is recorded', again.ok && mine(published).some((e) => e.kind === 30852), again.ok ? '' : again.message)
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the same team', why: WHY, from: 'QA' })
  check('words from the same team need no warning', out.ok && mine(published).some((e) => e.kind === 30852), out.ok ? '' : out.message)
  const none = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'x' })
  check('no why, nothing recorded', !none.ok && /--why/.test(none.message))
}

finish('journal')
