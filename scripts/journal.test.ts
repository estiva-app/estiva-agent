/**
 * `ship journal` (THE-29): a Decision or an Update recorded on a project's Journal,
 * asserted on the events that would reach the relay. Offline, over `fields-relay.ts`.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-highlight-is-one-type-and-its-word-is-a-field.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addrToNaddr, type SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, finish, mine, relay, run, signed, tag } from './fields-relay'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '../conformance/ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const peekManifest = JSON.parse(readFileSync(join(here, '../conformance/peek-manifest.json'), 'utf8')) as { event: SignedEvent }
const PRIVATE = '0f0f0f0f-0000-4000-8000-0000000000aa'
const WHY = 'said in a Claude session, 29 Nov'

const QA2 = 'c'.repeat(64)
const PRIVATE_TWO = '0f0f0f0f-0000-4000-8000-0000000000bb'
const project = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000001'], ['name', 'Launch plan'], ['buzz-channel', FOLDER]])
const privateProject = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000002'], ['name', 'Hiring'], ['buzz-channel', PRIVATE]])

/** QA (open), QA private (QA-1 only) and QA private two (QA-1 and QA-2, its issue LAU-2); the agent works for QA-1. */
function workspace({ owner = QA1 as string | null, roster = true } = {}) {
  const issue = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000001'], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const second = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000002'], ['title', 'Offer letter'], ['h', PRIVATE_TWO], ['a', addressOf(project)], ['ref', 'LAU-2']])
  const open = signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']])
  const closed = signed(QA1, 39000, [['d', PRIVATE], ['name', 'QA private'], ['private']])
  const closedTwo = signed(QA1, 39000, [['d', PRIVATE_TWO], ['name', 'QA private two'], ['private']])
  const lists = roster
    ? [signed(QA1, 39002, [['d', PRIVATE], ['p', QA1]]), signed(QA1, 39002, [['d', PRIVATE_TWO], ['p', QA1], ['p', QA2]])]
    : []
  // A member list for QA private two signed by someone other than the relay that signed its record: never counted.
  const forged = signed(QA2, 39002, [['d', PRIVATE_TWO], ['p', QA1]])
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', QA2, 'member'], ['member', SELF, 'member']])
  const profile = signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' }))
  const made = relay([manifest.event, peekManifest.event, project, privateProject, issue, second, open, closed, closedTwo, ...lists, forged, members, profile], {
    search: ['osnova.project', 'osnova.issue'],
  })
  ;(made.context as { owner?: () => string | undefined }).owner = () => owner ?? undefined
  return made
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
  // THE-25: the session names each entry in its reply by a link that opens it in the app of the file it is about.
  check('the answer links the entry on the host of the issue it is about, where Ship opens it beside the Journal', out.ok && out.answer.url === `https://ship.estiva.app/o/${addrToNaddr(String(out.answer.recorded))}`, out.ok ? String(out.answer.url) : '')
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
  check('words from a private team going into an open one are not recorded, and the answer says who more reads it', !out.ok && /QA is open to everyone in the company/.test(out.message) && /--wider-ok/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
  const valued = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the private team', why: WHY, from: 'QA private', 'wider-ok': 'yes' })
  check('--wider-ok with a value is refused, not read as no', !valued.ok && /takes no value/.test(valued.message) && mine(published).length === 0, valued.ok ? 'written' : valued.message)
  const again = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the private team', why: WHY, from: 'QA private', 'wider-ok': true })
  check('told to go ahead, it is recorded', again.ok && mine(published).some((e) => e.kind === 30852), again.ok ? '' : again.message)
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From a private project', why: WHY, from: addressOf(privateProject) })
  check('a project named as the place is read in its own team, so its private team warns', !out.ok && /QA private, where these words came from/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-2', title: 'Into a wider private team', why: WHY, from: 'QA private' })
  check(
    'a private Journal with one more member than the source warns with that member, and a member list the relay did not sign is ignored',
    !out.ok && /also read by 1 more person \(cccccccc…\)/.test(out.message) && mine(published).length === 0,
    out.ok ? 'written' : out.message,
  )
}

{
  const { context, published } = workspace({ roster: false })
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-2', title: 'Into a private team nobody can list', why: WHY, from: 'QA' })
  check('a private Journal whose readers cannot be read is not written to', !out.ok && /cannot be read here/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
}

{
  const { context, published } = workspace()
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'From the same team', why: WHY, from: 'QA' })
  check('words from the same team need no warning', out.ok && mine(published).some((e) => e.kind === 30852), out.ok ? '' : out.message)
}

{
  const { context, published } = workspace()
  const none = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'x' })
  check('no why, nothing recorded', !none.ok && /--why/.test(none.message) && mine(published).length === 0)
  const update = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'x', why: WHY, by: QA1 })
  check('--by on an Update, nothing recorded', !update.ok && /--word decision/.test(update.message) && mine(published).length === 0)
  const other = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Decided by someone else', why: WHY, by: QA2 })
  check('--by naming someone other than the person the agent works for: nothing recorded, nothing accepted', !other.ok && /only the person you work for/.test(other.message) && mine(published).length === 0, other.ok ? 'written' : other.message)
}

{
  const { context, published } = workspace({ owner: null })
  const out = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'No owner known', why: WHY, by: QA1 })
  check('--by when Estiva ID names no owner: nothing recorded', !out.ok && /sent no owner/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
}

{
  const { context, published } = workspace()
  const publish = context.relay.publish.bind(context.relay)
  context.relay.publish = (async (event: SignedEvent) =>
    event.kind === 1851 && event.tags.some((t) => t[0] === 'set' && t[1] === 'about') ? { ok: false, reason: 'rate-limited: slow down' } : publish(event)) as typeof context.relay.publish
  const out = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'Half way', why: WHY })
  const deleted = mine(published).find((e) => e.kind === 1851 && tag(e, 'field') === 'deleted')
  check(
    'an entry whose fields the relay refuses is deleted again, and the answer says nothing was recorded',
    !out.ok && /nothing was recorded/.test(out.message) && tag(deleted, 'value') === 'true' && tag(deleted, 'a') === addressOf(mine(published).find((e) => e.kind === 30852)!),
    out.ok ? 'written' : `${out.message} ${JSON.stringify(deleted?.tags)}`,
  )
}

finish('journal')
