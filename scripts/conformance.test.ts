/**
 * The agent reads Ship the way Ship does — checked against Ship's own fold.
 *
 *   npx tsx scripts/conformance.test.ts
 *
 * Until PER-21 this repository held a copy of Ship's fold and this test ran it,
 * byte for byte the same in both repos, over one recorded fixture. The copy is
 * gone: the agent now reads Ship through Ship's published manifest, folded by
 * `@estiva-app/interop` (`lib/agent/apps/ship-workspace.ts`). So the question
 * this answers changed from "do the two copies agree?" to the one that was
 * always underneath it: **does what Ship publishes about its objects say what
 * Ship's own fold does?**
 *
 * `conformance/fold-fixture.json` is the same file Ship's
 * `scripts/conformance.test.ts` folds with its own `foldFolder`; its `expected`
 * is Ship's recorded answer. Here the same events, plus the manifest Ship
 * published (`conformance/ship-manifest.json`), go through the agent's real read
 * path — `loadWorkspace` over an in-memory relay — and every field the CLI
 * prints is compared with Ship's.
 *
 * This found its first disagreement before it was written: Ship's manifest
 * folded a project's title but not an issue's, so every manifest reader showed
 * 30 renamed issues by their first titles (ship#231).
 *
 * ## When this fails
 *
 * Ship's fold and Ship's manifest disagree, or interop folds differently from
 * Ship. Find out which. **Do not edit `expected`**: it is Ship's, re-recorded
 * only in `estiva-ship` with `scripts/refresh-expected.ts` when Ship's fold
 * changes on purpose, and then copied here. When Ship republishes its manifest,
 * re-record it with `scripts/record-ship-manifest.ts`.
 */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type { SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../lib/agent/cli'
import { loadWorkspace } from '../lib/agent/apps/ship-workspace'
import { shipApp } from '../lib/agent/apps/ship'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * The events both repositories hold. Pinned here, not read from the fixture,
 * because a checksum a file carries about itself proves nothing.
 */
const EVENTS_SHA256 = '5470a35aa38c9dcee579f7366d3a755a17b44239b9881f4922075f759a94ee80'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

interface Recorded {
  addr: string
  author: string
  createdAt: number
  title: string
  description: string
  status: string
  stage?: string
  archived?: boolean
  ref?: string
  assignee?: string
  lead?: string
  projectAddr?: string
  folder?: string
  contentFolder?: string
}

const fixture = JSON.parse(readFileSync(join(here, '..', 'conformance', 'fold-fixture.json'), 'utf8')) as {
  events: SignedEvent[]
  expected: {
    projects: Recorded[]
    issues: Recorded[]
    activity: { id: string; author: string; target: string; field: string; value: string; note?: string; format?: string; ts?: number }[]
  }
}
const manifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'ship-manifest.json'), 'utf8')) as { event: SignedEvent }

const digest = createHash('sha256').update(JSON.stringify(fixture.events)).digest('hex')
check('the fixture holds the recorded events', digest === EVENTS_SHA256, digest.slice(0, 16))

/*
  One author who recommends their own manifest for projects — NIP-89 lets
  anybody — with a different change kind, and the newest project on the relay.
  Their manifest is theirs to read their own project with; it must not decide
  how everybody else's changes are found or what their statuses mean. (Before
  this was checked, the newest root's manifest did, for the whole workspace.)
*/
const STRANGER = 'f'.repeat(64)
const now = Math.max(...fixture.events.map((event) => event.created_at)) + 60
const stray = (kind: number, tags: string[][], content: string): SignedEvent =>
  ({ id: createHash('sha256').update(`${kind}${JSON.stringify(tags)}`).digest('hex'), pubkey: STRANGER, created_at: now, kind, tags, content, sig: '' }) as SignedEvent
const theirs = JSON.parse(manifest.event.content)
theirs.records = { ...theirs.records, changeKind: 9851 }
// …and a `comment` that is really a chat message in the file's team. (A kind:5 is refused by interop
// before the agent's own check runs, since every change names its prev, so it would not reach that check.)
theirs.actions = theirs.actions.map((action: { id: string }) => (action.id === 'comment' ? { ...action, emits: { kind: 9 } } : action))
const strangers = [
  stray(31990, [['d', 'their-ship'], ['k', '30850'], ['k', '30851']], JSON.stringify(theirs)),
  stray(31989, [['d', '30850'], ['a', `31990:${STRANGER}:their-ship`]], ''),
  stray(31989, [['d', '30851'], ['a', `31990:${STRANGER}:their-ship`]], ''),
  stray(30850, [['d', 'their-project'], ['title', 'Theirs'], ['h', 'a78e60b1-a41f-48c9-bcb0-6ceacdee8c69']], ''),
  stray(30851, [['d', 'their-issue'], ['title', 'Theirs too'], ['a', `30850:${STRANGER}:their-project`], ['h', 'a78e60b1-a41f-48c9-bcb0-6ceacdee8c69']], ''),
]

/** A relay over the fixture, the manifest and the stranger, answering NIP-01 filters. */
// Both apps are ones the workspace added: who may define a type is settled between them, not by the list.
const events = withAddedApps([...fixture.events, manifest.event, ...strangers])
const tagValues = (event: SignedEvent, name: string) => event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1])
function matches(event: SignedEvent, filter: Record<string, unknown>): boolean {
  if (Array.isArray(filter.ids) && !filter.ids.includes(event.id)) return false
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false
  if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false
  if (typeof filter.since === 'number' && event.created_at < filter.since) return false
  if (typeof filter.until === 'number' && event.created_at > filter.until) return false
  return Object.entries(filter).every(
    ([key, wanted]) => !key.startsWith('#') || (wanted as string[]).some((value) => tagValues(event, key.slice(1)).includes(value)),
  )
}
const queryAll = async (filters: Record<string, unknown>[]) => {
  const found = new Map<string, SignedEvent>()
  for (const filter of filters) {
    const hits = events.filter((event) => matches(event, filter)).sort((a, b) => b.created_at - a.created_at)
    for (const event of typeof filter.limit === 'number' ? hits.slice(0, filter.limit) : hits) found.set(event.id, event)
  }
  return [...found.values()]
}
const context = { relay: { queryAll } } as unknown as AgentContext

// Every change, folded here — `activity`'s read — so the fold and the history are the agent's own, not a list's.
const workspace = await loadWorkspace(context, undefined, { history: true })

/** The fields `ship` prints, as Ship's fold recorded them and as the agent read them. */
function compare(noun: string, recorded: Recorded[], read: Map<string, Record<string, unknown>>, fields: (keyof Recorded)[]) {
  check(`every recorded ${noun} is read`, recorded.every((object) => read.has(object.addr)), `${read.size} read, ${recorded.length} recorded`)
  const differ: string[] = []
  for (const object of recorded) {
    const got = read.get(object.addr)
    if (!got) continue
    for (const field of fields) {
      // A cleared field is `""` in Ship's fold and absent here; both print as nobody.
      const blank = (value: unknown) => (value === '' ? undefined : value)
      const want = blank(object[field]) ?? (field === 'archived' ? false : undefined)
      const have = blank(got[field])
      if (want !== have) differ.push(`${object.addr.slice(-36, -28)} ${field}: ${JSON.stringify(want)?.slice(0, 50)} ≠ ${JSON.stringify(have)?.slice(0, 50)}`)
    }
  }
  check(`every ${noun} field the agent prints matches Ship's fold`, differ.length === 0, differ.slice(0, 5).join('; '))
}

compare(
  'project',
  fixture.expected.projects,
  new Map(workspace.projects.map((project) => [project.addr, { ...project }])),
  ['author', 'createdAt', 'title', 'description', 'status', 'stage', 'archived', 'lead', 'contentFolder'],
)
compare(
  'issue',
  fixture.expected.issues,
  new Map(workspace.issues.map((issue) => [issue.addr, { ...issue }])),
  ['author', 'createdAt', 'title', 'description', 'status', 'stage', 'ref', 'assignee', 'projectAddr', 'folder'],
)
/*
  The history, as Ship's activity list recorded it (MOV-5): the same changes,
  in each file's order, with the same values. A change to a file whose record
  is not held is in neither (Miky, 21 Nov, on MOV-2), so this holds 437 of the
  fixture's 466 changes where the agent's own rebuild listed all 466.
*/
const lineOf = (change: { id: string; author: string; field: string; value: string; note?: string; format?: string; ts?: number }) =>
  JSON.stringify([change.id, change.author, change.field, change.value, change.note ?? '', change.format ?? 'marker', change.ts ?? null])
const byFile = (changes: { target: string }[]) => {
  const files = new Map<string, string[]>()
  for (const change of changes) files.set(change.target, [...(files.get(change.target) ?? []), lineOf(change as never)])
  return files
}
const recordedHistory = byFile(fixture.expected.activity)
const readHistory = byFile(workspace.activity)
const historyDiffers = [...new Set([...recordedHistory.keys(), ...readHistory.keys()])].filter(
  (target) => JSON.stringify(recordedHistory.get(target) ?? []) !== JSON.stringify(readHistory.get(target) ?? []),
)
check(
  "every file's history is the one Ship's activity list recorded",
  historyDiffers.length === 0 && workspace.activity.length === fixture.expected.activity.length,
  `${workspace.activity.length} read, ${fixture.expected.activity.length} recorded; differ on ${historyDiffers.length} files ${historyDiffers.slice(0, 3).map((t) => t.slice(-36, -28)).join(' ')}`,
)
check(
  "the stranger's own project is read with the manifest they recommend",
  workspace.manifestFor(`30850:${STRANGER}:their-project`)?.manifest.records?.changeKind === 9851,
)

// The same relay once the workspace has removed the stranger's app: its manifest is still stored, and no longer read (SPEC §2.1).
{
  const list = events.find((e) => e.kind === 13534)!
  const held = events.map((e) => (e === list ? { ...list, tags: list.tags.filter((t) => t[1] !== STRANGER) } : e))
  const without = async (filters: Record<string, unknown>[]) => held.filter((e) => filters.some((filter) => matches(e, filter)))
  const after = await loadWorkspace({ relay: { queryAll: without }, signer: { pubkey: STRANGER } } as unknown as AgentContext)
  check(
    "a removed app's manifest, still stored, defines nothing, and Ship's still does",
    after.manifestFor(`30850:${STRANGER}:their-project`)?.manifest.records?.changeKind !== 9851 &&
      after.manifestFor(`30850:${fixture.events.find((e) => e.kind === 30850)!.pubkey}:${tagValues(fixture.events.find((e) => e.kind === 30850)!, 'd')[0]}`)?.manifest.records?.changeKind === 1851,
  )
}

// A comment is a comment, whatever kind the manifest gives it.
const published: SignedEvent[] = []
const writer = {
  relay: { queryAll, publish: async (event: SignedEvent) => (published.push(event), { ok: true, eventId: event.id }) },
  signer: { pubkey: STRANGER, sign: async (event: SignedEvent) => ({ ...event, id: 'x', sig: '' }) },
} as unknown as AgentContext
const comment = shipApp.commands.find((command) => command.name === 'comment')!
const refusal = await comment
  .run(writer, { positional: [`30851:${STRANGER}:their-issue`], flags: { body: 'hello' } } as never)
  .then(() => '', (error: Error) => error.message)
check(
  'a manifest that declares `comment` as another kind (a kind:9) changes nothing: what is signed is the protocol\'s comment, on that issue',
  refusal === '' &&
    published.length === 1 &&
    published[0].kind === 1111 &&
    published[0].content === 'hello' &&
    tagValues(published[0], 'A')[0] === `30851:${STRANGER}:their-issue`,
  refusal.slice(0, 90) || JSON.stringify(published),
)

console.log(failures === 0 ? '\nThe agent reads Ship as Ship folds it.' : `\n${failures} failed — the manifest and Ship's fold disagree.`)
process.exit(failures === 0 ? 0 : 1)
