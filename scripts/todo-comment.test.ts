/**
 * CLA-4: `ship comment` takes a To-do by its link or address, and writes the comment Ship shows under
 * the To-do's Comments: a NIP-22 comment on the highlight's address, in its team, as `file comment`
 * writes it. Asserted on the events that would reach the relay. Offline, over `fields-relay.ts`.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-comment-is-the-same-object-in-every-app.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type SignedEvent } from '@estiva-app/protocol'
import { FOLDER, QA1, SELF, addressOf, check, finish, mine, relay, run, signed, tag } from './fields-relay'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '../conformance/ship-manifest.json'), 'utf8')) as { event: SignedEvent }
const project = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000001'], ['name', 'Launch plan'], ['buzz-channel', FOLDER], ['key', 'LAU']])

/** One project, LAU, with LAU-1; the agent works for QA-1. */
function workspace() {
  const issue = signed(QA1, 30851, [['d', 'beef0000-0000-4000-8000-000000000001'], ['title', 'Login is slow'], ['h', FOLDER], ['a', addressOf(project)], ['ref', 'LAU-1']])
  const team = signed(QA1, 39000, [['d', FOLDER], ['name', 'QA']])
  const members = signed(QA1, 13534, [['member', QA1, 'member'], ['member', SELF, 'member']])
  const made = relay(withAddedApps([manifest.event, project, issue, team, members, signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' }))]), { search: ['osnova.project', 'osnova.issue'] })
  ;(made.context as { owner?: () => string }).owner = () => QA1
  return made
}

async function recordTodo(context: Parameters<typeof run>[0], title: string) {
  const out = await run(context, 'journal', [], { word: 'todo', about: 'Launch plan', title, why: 'found while building CLA-4' })
  if (!out.ok) throw new Error(`setup: the To-do was not recorded: ${out.message}`)
  return { address: String(out.answer.recorded), url: String(out.answer.url) }
}

const commentsOf = (events: SignedEvent[]) => events.filter((e) => e.kind === 1111)

// A To-do by its address, then by the link `journal` printed: each is one comment on the To-do, in its team.
{
  const { context, published } = workspace()
  const todo = await recordTodo(context, 'Show the empty state')
  for (const [how, reference] of [['address', todo.address], ['link', todo.url]] as const) {
    const before = mine(published).length
    const out = await run(context, 'comment', [reference], { body: `Seen on the login page (${how})` })
    const written = mine(published).slice(before)
    const [comment] = commentsOf(written)
    check(
      `by its ${how}, a To-do takes one comment on its own address, in its team`,
      out.ok && written.length === 1 && tag(comment, 'A') === todo.address && tag(comment, 'K') === '30852' && tag(comment, 'h') === FOLDER &&
        comment?.content === `Seen on the login page (${how})`,
      out.ok ? JSON.stringify(written.map((e) => [e.kind, e.tags])) : out.message,
    )
    check(`by its ${how}, the answer names the To-do and the comment`, out.ok && (out.answer.commented as { file?: string })?.file === 'Show the empty state' && out.answer.eventId === comment?.id, out.ok ? JSON.stringify(out.answer) : out.message)
  }
}

// A To-do that became an issue is the issue now: its old address comments on the issue.
{
  const { context, published } = workspace()
  const todo = await recordTodo(context, 'Cache the login')
  const made = await run(context, 'convert', [todo.address], { by: QA1, why: 'said in a Claude session, 7 Dec 2026' })
  if (!made.ok) throw new Error(`setup: the To-do was not converted: ${made.message}`)
  const before = mine(published).length
  const out = await run(context, 'comment', [todo.address], { body: 'On the issue now' })
  const [comment] = commentsOf(mine(published).slice(before))
  check(
    'by the address it had as a To-do, an issue it became takes the comment on the issue',
    out.ok && tag(comment, 'A') === `30851:${SELF}:${todo.address.split(':')[2]}` && tag(comment, 'K') === '30851',
    out.ok ? JSON.stringify(comment?.tags) : out.message,
  )
}

// An issue by its ref still takes its comment as before; a decision is not a To-do and is refused.
{
  const { context, published } = workspace()
  const before = mine(published).length
  const out = await run(context, 'comment', ['LAU-1'], { body: 'Still slow' })
  const [comment] = commentsOf(mine(published).slice(before))
  check('an issue by its ref takes the comment on the issue', out.ok && tag(comment, 'A') === `30851:${QA1}:beef0000-0000-4000-8000-000000000001`, out.ok ? JSON.stringify(comment?.tags) : out.message)

  const decision = await run(context, 'journal', [], { word: 'decision', about: 'Launch plan', title: 'Ship it on Friday', why: 'said in a Claude session, 7 Dec 2026', by: QA1 })
  if (!decision.ok) throw new Error(`setup: the decision was not recorded: ${decision.message}`)
  const after = mine(published).length
  const refused = await run(context, 'comment', [String(decision.answer.recorded)], { body: 'x' })
  check(
    'a Journal Decision is no To-do and no issue: refused by its title, nothing written',
    !refused.ok && refused.message.includes('“Ship it on Friday” is a signal (decision), not an issue or a To-do') && mine(published).length === after,
    refused.ok ? JSON.stringify(refused.answer) : refused.message,
  )
}

// A link names its file by id: when somebody else publishes a file under the same id, it names none.
{
  const { context, published, events } = workspace()
  const id = 'beef0000-0000-4000-8000-000000000001'
  events.push(signed('d'.repeat(64), 30851, [['d', id], ['title', 'Login is slow'], ['h', 'f0f0f0f0-0000-4000-8000-000000000009']]))
  const before = mine(published).length
  const out = await run(context, 'comment', [`https://ship.estiva.app/issue/login-is-slow-${id}`], { body: 'Meant for the real one' })
  check(
    'a link whose id two authors hold is refused, and no comment lands on either',
    !out.ok && /names more than one file/.test(out.message) && commentsOf(mine(published).slice(before)).length === 0,
    out.ok ? JSON.stringify(out.answer) : out.message,
  )
}

finish('To-do comment')
