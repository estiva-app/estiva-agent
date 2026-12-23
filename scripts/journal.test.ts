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
import { withAddedApps } from './added-apps'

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
  const made = relay(withAddedApps([manifest.event, peekManifest.event, project, privateProject, issue, second, open, closed, closedTwo, ...lists, forged, members, profile]), {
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
  // NOA-8 (Miky at kickoff): "me" names nobody here, so the agent's own call never lands accepted under its person.
  const me = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'My own call', why: WHY, by: 'me' })
  check('--by me is refused, nothing recorded, and the answer says to name the person or leave --by out', !me.ok && /never "me"/.test(me.message) && /without --by/.test(me.message) && mine(published).length === 0, me.ok ? 'written' : me.message)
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

// THE-24: an answer the person the agent works for wrote in the conversation is their approval; the signer decides, never the name.
{
  const { context, published, events } = workspace()
  const lau1 = 'beef0000-0000-4000-8000-000000000001'
  const issueAddr = `30851:${QA1}:${lau1}`
  const theirs = signed(QA1, 1111, [['A', issueAddr], ['K', '30851'], ['P', QA1], ['a', issueAddr], ['k', '30851'], ['p', QA1], ['h', FOLDER]], 'Live, not every 5 minutes.')
  const named = signed(QA2, 1111, [['A', issueAddr], ['K', '30851'], ['P', QA1], ['a', issueAddr], ['k', '30851'], ['p', QA1], ['h', FOLDER]], 'Live, not every 5 minutes.')
  const elsewhere = signed(QA1, 1111, [['A', `30851:${QA1}:beef0000-0000-4000-8000-000000000002`], ['K', '30851'], ['h', FOLDER]], 'Live.')
  // A change they signed on the issue tags it too, and is no answer.
  const statusChange = signed(QA1, 1851, [['a', issueAddr], ['O', lau1], ['h', FOLDER], ['field', 'status'], ['value', 'done']], 'closing it')
  // A message of theirs in another team's topic that only links the issue (`a`, PEEKM-7) is not in its conversation.
  const linking = signed(QA1, 1111, [['A', '30840:' + QA1 + ':topic-1'], ['K', '30840'], ['a', issueAddr], ['h', PRIVATE]], 're the issue: we drop vendor X')
  events.push(theirs, named, elsewhere, statusChange, linking)

  const out = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Updates arrive live', answer: theirs.id })
  const { text, fields } = entryOf(published)
  check(
    'their own comment lands accepted, decided by them, linking the comment and copying none of its words',
    out.ok && sets(fields).join() === `about=${lau1},decider=${QA1},status=accepted` && text === undefined &&
      /^answered in LAU-1's conversation, \d+ \w+ \d{4}: https:\/\//.test(String(fields?.content)) && !String(fields?.content).includes(theirs.id) &&
      String(out.answer.reads).startsWith('Decision · Decided by QA-1'),
    out.ok ? JSON.stringify(fields?.tags) : out.message,
  )
  const forged = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Updates arrive live (QA-2)', answer: named.id })
  const quoted = entryOf(published.slice(published.findIndex((e) => e.kind === 30852 && sets(e).includes('title=Updates arrive live (QA-2)'))))
  check(
    'a comment someone else signed, whatever name it shows, is recorded as the agent\'s call, Proposed, linking it',
    forged.ok && sets(quoted.fields).join() === `about=${lau1},decider=${SELF}` && /^said in LAU-1's conversation/.test(String(quoted.fields?.content)) && /not by the person you work for/.test(String(forged.answer.note)),
    forged.ok ? JSON.stringify(quoted.fields?.tags) : forged.message,
  )
  const before = mine(published).length
  const other = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Updates arrive live', answer: elsewhere.id })
  check('a comment on another issue is refused: nothing recorded', !other.ok && /no comment in LAU-1/.test(other.message) && mine(published).length === before, other.ok ? 'written' : other.message)
  const change = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Updates arrive live', answer: statusChange.id })
  const linked = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Drop vendor X', answer: linking.id })
  check('a message elsewhere that only links the issue is no answer: refused, nothing recorded', !linked.ok && /no comment in LAU-1/.test(linked.message) && mine(published).length === before, linked.ok ? 'written' : linked.message)
  check('a change they signed on the issue is no answer: refused, nothing recorded', !change.ok && /no comment in LAU-1/.test(change.message) && mine(published).length === before, change.ok ? 'written' : change.message)
  const both = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'x', answer: theirs.id, by: QA1 })
  check('--answer with --by is refused: the comment\'s signer decides', !both.ok && /without --by/.test(both.message) && mine(published).length === before, both.ok ? 'written' : both.message)
}

// THE-24: `show` and `status` read the Journal, so kickoff and the reviewers find a decision there, not in a description.
{
  const { context, events } = workspace()
  const PR = 'https://github.com/estiva-app/ship/pull/457'
  const decided = await run(context, 'journal', [], { word: 'decision', about: 'LAU-1', title: 'Ship it on Friday', why: WHY, by: QA1 })
  const landed = await run(context, 'journal', [], { word: 'update', about: 'LAU-1', title: 'Login is fast now', why: `merged in ${PR} and checked as QA-1` })
  const planned = await run(context, 'journal', [], { word: 'update', about: 'Launch plan', title: 'The plan is out', why: WHY })
  if (!decided.ok || !landed.ok || !planned.ok) throw new Error('setup: the three entries were not recorded')

  // Written by hand, with a clock that moves: an older and a newer entry about LAU-1, one moved off it,
  // one deleted, and a highlight whose word the Journal does not draw.
  const lau1 = 'beef0000-0000-4000-8000-000000000001'
  const crafted = (d: string, word: string, title: string, about: string) => {
    const root = signed(QA1, 30852, [['d', d], ['k', 'osnova.highlight'], ['h', FOLDER], ['set', 'title', title], ['set', 'word', word]])
    const change = signed(QA1, 1851, [['a', addressOf(root)], ['O', d], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'about'], ['value', about], ['o', about], ['prev', root.id]], 'said in the issue')
    events.push(root, change)
    return { root, change }
  }
  const older = crafted('dec00000-0000-4000-8000-000000000001', 'decision', 'Older call', lau1)
  crafted('dec00000-0000-4000-8000-000000000002', 'decision', 'Newer call', lau1)
  // QA-1 marks the older call replaced by the newer one.
  events.push(
    signed(QA1, 1851, [['a', addressOf(older.root)], ['O', 'dec00000-0000-4000-8000-000000000001'], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'replacement'], ['value', 'dec00000-0000-4000-8000-000000000002'], ['prev', older.root.id]]),
    signed(QA1, 1851, [['a', addressOf(older.root)], ['O', 'dec00000-0000-4000-8000-000000000001'], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'status'], ['value', 'superseded'], ['stage', 'status', 'superseded'], ['prev', older.root.id]]),
  )
  const moved = crafted('dec00000-0000-4000-8000-000000000003', 'decision', 'Moved to another issue', lau1)
  events.push(signed(QA1, 1851, [['a', addressOf(moved.root)], ['O', 'dec00000-0000-4000-8000-000000000003'], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'about'], ['value', 'beef0000-0000-4000-8000-000000000002'], ['o', 'beef0000-0000-4000-8000-000000000002'], ['prev', moved.change.id]]))
  const gone = crafted('dec00000-0000-4000-8000-000000000004', 'decision', 'Deleted call', lau1)
  events.push(signed(QA1, 1851, [['a', addressOf(gone.root)], ['O', 'dec00000-0000-4000-8000-000000000004'], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'deleted'], ['value', 'true'], ['prev', gone.root.id]]))
  crafted('dec00000-0000-4000-8000-000000000005', 'insight', 'An insight is not on the Journal', lau1)
  // Someone else names QA-1 as the decider of QA-1's own entry: still said, so a reader sees who did it.
  const renamed = crafted('dec00000-0000-4000-8000-000000000006', 'decision', 'Renamed decider', lau1)
  events.push(signed(QA2, 1851, [['a', addressOf(renamed.root)], ['O', 'dec00000-0000-4000-8000-000000000006'], ['K', 'osnova.highlight'], ['h', FOLDER], ['field', 'decider'], ['value', SELF], ['p', SELF], ['prev', renamed.root.id]]))

  const issue = await run(context, 'show', ['LAU-1'])
  const journal = ((issue.ok ? issue.answer.journal : undefined) ?? []) as { word: string; title: string; status: string; reads: string; about: string; why: string; url?: string }[]
  const titles = journal.map((e) => e.title)
  check('an issue lists the decisions and updates about it', ['Ship it on Friday', 'Login is fast now', 'Older call', 'Newer call'].every((t) => titles.includes(t)), JSON.stringify(titles))
  check('not one about its project, one moved to another issue, a deleted one, or another word', titles.length > 0 && !['The plan is out', 'Moved to another issue', 'Deleted call', 'An insight is not on the Journal'].some((t) => titles.includes(t)), JSON.stringify(titles))
  check('newest first', titles.indexOf('Newer call') < titles.indexOf('Older call'), JSON.stringify(titles))
  const friday = journal.find((e) => e.title === 'Ship it on Friday')
  check(
    'a decision says who decided, who wrote it, its status and where it was said',
    friday?.word === 'decision' && friday.status === 'accepted' && friday.reads.startsWith('Decided by QA-1 · written by ') && friday.why === WHY && friday.about === 'LAU-1',
    JSON.stringify(friday),
  )
  check('a decision nobody accepted reads as proposed, with nobody named as accepting it', journal.find((e) => e.title === 'Newer call')?.status === 'proposed' && !('statusBy' in (journal.find((e) => e.title === 'Newer call') ?? {})), JSON.stringify(journal.find((e) => e.title === 'Newer call')))
  const replaced = journal.find((e) => e.title === 'Older call') as { status?: string; statusBy?: string; replacedBy?: string } | undefined
  check(
    'a replaced decision says who replaced it and with which',
    replaced?.status === 'superseded' && /^superseded by QA-1, \d+ \w+ \d{4}$/.test(String(replaced.statusBy)) && replaced.replacedBy === 'Newer call',
    JSON.stringify(replaced),
  )
  check('a decider named by someone other than its writer says who named them', /^Decided by aaaaaaaa… \(named by cccccccc…\) · written by QA-1$/.test(String(journal.find((e) => e.title === 'Renamed decider')?.reads)), String(journal.find((e) => e.title === 'Renamed decider')?.reads))
  check('an accepted decision says who accepted it', /^accepted by /.test(String((friday as { statusBy?: string } | undefined)?.statusBy)), JSON.stringify(friday))
  check('each entry links to where it opens beside the Journal', Boolean(friday?.url?.startsWith('https://ship.estiva.app/o/naddr1')), String(friday?.url))

  const project = await run(context, 'show', ['Launch plan'])
  const all = (((project.ok ? project.answer.journal : undefined) ?? []) as { title: string; about: string }[])
  check(
    'a project lists the entries about it and about its issues, each saying which',
    all.some((e) => e.title === 'The plan is out' && e.about === 'Launch plan') && all.some((e) => e.title === 'Ship it on Friday' && e.about === 'LAU-1') && all.some((e) => e.title === 'Moved to another issue' && e.about === 'LAU-2'),
    JSON.stringify(all.map((e) => [e.title, e.about])),
  )

  const where = await run(context, 'status', ['LAU-1'])
  check('status names the pull request an Update on the issue names', where.ok && where.answer.pullRequest === PR, where.ok ? String(where.answer.pullRequest) : where.message)
}

// HIGH-7: the signals a project added from a page are read with its own entries, as Ship's tabs show them.
{
  const { context, events } = workspace()
  const projectAddr = addressOf(project)
  const projectD = 'c0ffee00-0000-4000-8000-000000000001'
  const issueRoot = events.find((e) => e.kind === 30851 && tag(e, 'd') === 'beef0000-0000-4000-8000-000000000001')!
  const signal = (d: string, word: string, title: string, adder = QA1) => {
    const root = signed(QA2, 30852, [['d', d], ['k', 'osnova.highlight'], ['h', FOLDER], ['o', 'page0000-0000-4000-8000-000000000001'], ['set', 'word', word], ['set', 'title', title]])
    // The project's Add: its own entry listing the signal (§6.14).
    const add = signed(adder, 1851, [['a', projectAddr], ['O', projectD], ['field', `lists:${d}`], ['value', 'true'], ['h', FOLDER], ['o', d], ['prev', project.id]])
    events.push(root, add)
    return add
  }
  signal('51900000-0000-4000-8000-000000000001', 'decision', 'Calls stay in Leaf')
  signal('51900000-0000-4000-8000-000000000002', 'todo', 'Ask Katerina about the empty state')
  const keptAdd = signal('51900000-0000-4000-8000-000000000003', 'todo', 'Hire a designer')
  signal('51900000-0000-4000-8000-000000000004', 'todo', 'Write the onboarding page')
  signal('51900000-0000-4000-8000-000000000005', 'insight', 'People read the Journal first')
  // A key with no profile (no person) adds a Decision, and answers a To-do: neither counts.
  signal('51900000-0000-4000-8000-000000000006', 'decision', 'Added by a script', QA2)
  // QA-1 keeps one for Later on the project, beside its add; an issue lists another (made an issue from it).
  events.push(
    signed(QA1, 1851, [['a', projectAddr], ['O', projectD], ['field', 'status:51900000-0000-4000-8000-000000000003'], ['value', 'open'], ['stage', 'status:51900000-0000-4000-8000-000000000003', 'accepted'], ['h', FOLDER], ['o', '51900000-0000-4000-8000-000000000003'], ['prev', keptAdd.id]]),
    // …nor undoes a person's: a newer No for the one QA-1 kept.
    signed(QA2, 1851, [['a', projectAddr], ['O', projectD], ['field', 'status:51900000-0000-4000-8000-000000000003'], ['value', 'rejected'], ['stage', 'status:51900000-0000-4000-8000-000000000003', 'rejected'], ['h', FOLDER], ['o', '51900000-0000-4000-8000-000000000003'], ['prev', project.id]]),
    signed(QA2, 1851, [['a', projectAddr], ['O', projectD], ['field', 'status:51900000-0000-4000-8000-000000000002'], ['value', 'open'], ['stage', 'status:51900000-0000-4000-8000-000000000002', 'accepted'], ['h', FOLDER], ['o', '51900000-0000-4000-8000-000000000002'], ['prev', project.id]]),
    signed(QA1, 1851, [['a', addressOf(issueRoot)], ['O', tag(issueRoot, 'd')!], ['field', 'lists:51900000-0000-4000-8000-000000000004'], ['value', 'true'], ['h', FOLDER], ['o', '51900000-0000-4000-8000-000000000004'], ['prev', issueRoot.id]]),
  )

  const shown = await run(context, 'show', ['Launch plan'])
  type Line = { word: string; title: string; status: string; about: string; added?: true; kept?: string }
  const journal = ((shown.ok ? shown.answer.journal : undefined) ?? []) as Line[]
  const todos = ((shown.ok ? shown.answer.todos : undefined) ?? []) as Line[]
  const decision = journal.find((e) => e.title === 'Calls stay in Leaf')
  check('an added Decision is on the project’s Journal, decided by the add', decision?.added === true && decision.status === 'accepted' && decision.about === 'Launch plan', JSON.stringify(decision))
  check('of the added signals, the Journal holds the Decision and not the Insight', journal.some((e) => e.title === 'Calls stay in Leaf') && !journal.some((e) => e.title === 'People read the Journal first' || e.title === 'Added by a script'), JSON.stringify(journal.map((e) => e.title)))
  const waiting = todos.find((e) => e.title === 'Ask Katerina about the empty state')
  check('an added To-do nobody answered waits among the To-dos', waiting?.added === true && waiting.status === 'proposed' && !waiting.kept, JSON.stringify(waiting))
  const kept = todos.find((e) => e.title === 'Hire a designer')
  check('an added To-do the project kept is marked kept for Later', kept?.status === 'open' && kept.kept === 'for Later', JSON.stringify(kept))
  check(
    'of the added To-dos, the one an issue of the project lists is no longer a To-do',
    todos.filter((e) => e.added).map((e) => e.title).sort().join() === 'Ask Katerina about the empty state,Hire a designer',
    JSON.stringify(todos.map((e) => e.title)),
  )
}

finish('journal')
