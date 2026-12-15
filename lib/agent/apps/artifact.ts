/**
 * Saving a page an AI made as an Artifact (CLAUD-3; SPEC §13.7, TYPES.md `osnova.artifact`).
 *
 * A page comes in as HTML. The protocol package's save rule keeps it to the allowlist, gives every block its id,
 * and turns the maker's `data-signal` and `data-comment` passages into signals and comments, minus any a person
 * already reviewed. This module writes what that plan says, in §13.7's order, every event signed by this key:
 *
 * 1. a new Artifact's first record (`kind:30852`, `["k", "osnova.artifact"]`), then the team's `kind:1852` `add`
 *    naming it (§3.3 "place"), so the team lists it once a reader can;
 * 2. the text change (`kind:1851`, `estiva-html-1`), following the text it replaces;
 * 3. one signal per mark, pinned to that change, telling whoever made the page when it is not this key's person (§6.1);
 * 4. one comment per `data-comment`, anchored on its passage, in the Artifact's conversation.
 *
 * No app's listing can name the type yet (SPEC §6.1), so nothing here goes through a manifest: these are the SPEC's
 * own shapes, as a signal's are (record claude-learns-each-app-from-its-manifest).
 *
 * Every event is built, sized and signed before the first is sent, so a refused page publishes nothing.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-ai-made-page-is-an-artifact-and-every-signal-its-maker-marks-is-made-on-the-page.md
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { listFolderRecords, openFile, TEXT_FIELD, type FolderRecord } from '@estiva-app/interop'
import {
  ARTIFACT_TYPE,
  artifactRootEvent,
  artifactSignalMark,
  eventFits,
  planArtifactSaveFromHtml,
  type ArtifactSavePlan,
} from '@estiva-app/protocol/artifact-save'
import { buildFolderCommand, CONTENT_FORMAT_TAG, HTML_FORMAT, markHighlightEvent, passagesOf, type SignedEvent } from '@estiva-app/protocol'
import { KIND_CHANGE, KIND_COMMENT } from '@estiva-app/conversation'
import { folderOfFile, pointerOf, published, relayQuery } from '../act-on-file'
import { BadRequest, flagValue, type AgentCommand, type AgentContext } from '../cli'
import { tellOf } from './marks'

const KIND_NAMED_FILE = 30852
const KIND_FOLDER_COMMAND = 1852
const HIGHLIGHT = 'osnova.highlight'

type Unsigned = { kind: number; created_at: number; content: string; tags: string[][] }

/** The page's HTML: `--html <path>`, or `-` for standard input, or `--html-text` as given (the MCP tool's). */
async function htmlOf(args: Parameters<AgentCommand['run']>[1]): Promise<string> {
  const text = flagValue(args, 'html-text')
  if (text !== undefined) return text
  const path = flagValue(args, 'html')
  if (!path) throw new BadRequest('save-artifact needs --html <path to the page> (or - for standard input). Nothing was published.')
  if (path === '-') {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString('utf8')
  }
  return readFile(path, 'utf8')
}

/** A team by its name or id, among the teams this key can read. */
function teamOf(folders: FolderRecord[], reference: string): FolderRecord {
  const byId = folders.find((f) => f.id === reference)
  if (byId) return byId
  const named = folders.filter((f) => (f.name ?? '').toLowerCase() === reference.trim().toLowerCase())
  if (named.length === 1) return named[0]
  if (named.length > 1) throw new BadRequest(`More than one team is called "${reference}": name it by its id (${named.map((f) => f.id).join(', ')}). Nothing was published.`)
  throw new BadRequest(`No team called "${reference}" that this key can read. Nothing was published.`)
}

/** An Artifact as it stands: its team, its text and the save it is at, and what people did to its marks and comments. */
interface Stored {
  address: string
  d: string
  maker: string
  team: string
  title?: string
  body: string
  /** The save the text stands at: its current change, or the first record when it was never written. */
  pin: string
  signals: { word?: string; blocks: string[] }[]
  comments: { text: string; blocks: string[] }[]
}

export async function readArtifact(context: AgentContext, address: string): Promise<Stored> {
  const pointer = pointerOf(address)
  if (pointer.kind !== KIND_NAMED_FILE) throw new BadRequest(`${address} is not an Artifact (a kind:30852). Nothing was published.`)
  const query = relayQuery(context)
  const [opened, team] = await Promise.all([openFile(query, { kind: pointer.kind, pubkey: pointer.pubkey, d: pointer.identifier }, { text: true }), folderOfFile(context, address)])
  if (!opened || !team) throw new BadRequest(`Nothing readable at ${address}: no such Artifact, or one in a team this key cannot read.`)
  if (!opened.root.tags.some((t) => t[0] === 'k' && t[1] === ARTIFACT_TYPE)) throw new BadRequest(`${address} is not an Artifact. Nothing was published.`)
  const field = opened.fields[TEXT_FIELD]
  if (field && field.format !== HTML_FORMAT) throw new BadRequest(`${address} holds text that is not a page (${field.format ?? 'marker text'}). Nothing was published.`)
  const [highlights, comments] = await Promise.all([
    query([{ kinds: [KIND_NAMED_FILE], '#k': [HIGHLIGHT], '#o': [pointer.identifier] }]) as Promise<SignedEvent[]>,
    query([{ kinds: [KIND_COMMENT], '#A': [address] }]) as Promise<SignedEvent[]>,
  ])
  const sourceChanges = highlights.length
    ? ((await query([{ kinds: [KIND_CHANGE], '#a': highlights.map((h) => `${KIND_NAMED_FILE}:${h.pubkey}:${tag(h, 'd')}`) }])) as SignedEvent[])
    : []
  return {
    address,
    d: pointer.identifier,
    maker: pointer.pubkey,
    team,
    title: opened.fields.title?.value ?? opened.root.tags.find((t) => t[0] === 'set' && t[1] === 'title')?.[2],
    body: field?.value ?? '',
    pin: field?.id ?? opened.root.id,
    signals: highlights.map((h) => priorSignal(h, sourceChanges)),
    // Top-level comments on a passage, resolved ones included (§13.7): a reply carries `e`.
    comments: comments
      .filter((c) => !c.tags.some((t) => t[0] === 'e'))
      .map((c) => ({ text: c.content, blocks: c.tags.filter((t) => t[0] === 'block').flatMap((t) => t.slice(1)) }))
      .filter((c) => c.blocks.length > 0),
  }
}

const tag = (event: { tags: string[][] }, name: string) => event.tags.find((t) => t[0] === name)?.[1]

/**
 * A signal as a review left it: the word on its **first record** (a word someone changed since is a review too) and
 * every block its passages name, first record and every `sources` change since, deleted ones included (§13.7).
 */
export function priorSignal(root: SignedEvent, changes: SignedEvent[]): { word?: string; blocks: string[] } {
  const address = `${KIND_NAMED_FILE}:${root.pubkey}:${tag(root, 'd')}`
  // A first record holds its fields as `["set", field, value]` (§6.1).
  const first = (field: string) => root.tags.find((t) => t[0] === 'set' && t[1] === field)?.[2]
  const sources = [first('sources'), ...changes.filter((c) => tag(c, 'a') === address && tag(c, 'field') === 'sources').map((c) => tag(c, 'value'))]
  const blocks = new Set<string>()
  for (const value of sources) {
    if (!value) continue
    for (const passage of passagesOf(value) ?? []) if ('blocks' in passage) for (const id of passage.blocks) blocks.add(id)
  }
  const word = first('word')
  return { ...(word ? { word } : {}), blocks: [...blocks] }
}

/** What the save left out, in a person's words, for Claude's answer. Empty when nothing was. */
export function leftOut(removed: ArtifactSavePlan['removed']): string[] {
  const out: string[] = []
  const count = (n: number, one: string, many: string) => n > 0 && out.push(`${n} ${n === 1 ? one : many}`)
  if (removed.scripts > 0) out.push('scripts')
  count(removed.pictures, 'outside picture', 'outside pictures')
  count(removed.fonts, 'outside font', 'outside fonts')
  // A part that needed a script to draw is left as a placeholder on the page: say which.
  const lost = [...new Set(removed.lost)]
  if (lost.length) out.push(`${removed.lost.length === 1 ? 'a part' : `${removed.lost.length} parts`} that needed a script to draw (${lost.join(', ')})`)
  count(removed.marks, 'mark on words the page does not hold', 'marks on words the page does not hold')
  return out
}

/** Sign everything first; send only when all of it fits (§6.10), so a refusal leaves nothing behind. */
async function signAll(context: AgentContext, events: Unsigned[]): Promise<SignedEvent[]> {
  const signed: SignedEvent[] = []
  for (const event of events) signed.push((await context.signer.sign({ ...event, pubkey: context.signer.pubkey } as never)) as SignedEvent)
  return signed
}

function refusal(plan: Extract<ArtifactSavePlan, { ok: false }>): never {
  throw new BadRequest(`Not saved: ${plan.reason} Nothing was published.`)
}

/** The text change: the body, following the text it replaces (or the first record), with the agent's why. */
export function textChange(stored: { address: string; d: string; team: string }, body: string, prev: string, note: string, at: number): Unsigned {
  return {
    kind: KIND_CHANGE,
    created_at: Math.floor(at / 1000),
    content: note,
    tags: [
      ['a', stored.address],
      ['O', stored.d],
      ['K', ARTIFACT_TYPE],
      ['field', TEXT_FIELD],
      ['value', body],
      ['h', stored.team],
      ['ts', String(at)],
      ['prev', prev],
      [CONTENT_FORMAT_TAG, HTML_FORMAT],
    ],
  }
}

/** A comment on a passage (§6.4, §13.6), naming the Artifact by its address and by its id and type. */
export function passageComment(stored: { address: string; d: string; team: string; maker: string }, text: string, place: string[][], at: number): Unsigned {
  return {
    kind: KIND_COMMENT,
    created_at: Math.floor(at / 1000),
    content: text,
    tags: [
      ['A', stored.address],
      ['K', String(KIND_NAMED_FILE)],
      ['P', stored.maker],
      ['O', stored.d],
      ['K', ARTIFACT_TYPE],
      ['a', stored.address],
      ['k', String(KIND_NAMED_FILE)],
      ['o', stored.d],
      ['k', ARTIFACT_TYPE],
      ['p', stored.maker],
      ...place,
      ['h', stored.team],
      ['ts', String(at)],
    ],
  }
}

async function tellFor(context: AgentContext, maker: string): Promise<string | undefined> {
  const me = context.signer.pubkey
  if (!context.owner?.()) throw new BadRequest('This key carries no owner from Estiva ID, so whom a mark should tell cannot be known. Sign in again, then save. Nothing was published.')
  const [profile] = maker === me ? [] : ((await context.relay.queryAll([{ kinds: [0], authors: [maker] }] as never)) as SignedEvent[]).sort((a, b) => b.created_at - a.created_at)
  return tellOf(maker, profile, me, context.owner?.())
}

export const saveArtifactCommand: AgentCommand = {
  name: 'save-artifact',
  signs: [KIND_NAMED_FILE, KIND_FOLDER_COMMAND, KIND_CHANGE, KIND_COMMENT],
  summary: 'save an HTML page to a Leaf team as an Artifact, or a new version of one: scripts and outside pictures go, marks become signals',
  usage:
    'save-artifact (--folder <team name|id> | --to <30852:pubkey:d> --version <pin from `file artifact`>) --html <path|-> [--title "..."] [--summary "..."] [--why "..."]',
  async run(context, args) {
    const html = await htmlOf(args)
    const to = flagValue(args, 'to')
    const folderRef = flagValue(args, 'folder')
    if (!to && !folderRef) throw new BadRequest('save-artifact needs --folder, the team to save the page in (ask which when none was named), or --to, the Artifact to save a new version of. Nothing was published.')
    const why = flagValue(args, 'why')?.trim()
    const me = context.signer.pubkey
    const now = Date.now()

    if (to) {
      const version = flagValue(args, 'version')
      if (!version) throw new BadRequest('A new version needs --version, the `version` `file artifact` printed when you read the page. Nothing was published.')
      const stored = await readArtifact(context, to)
      if (stored.pin !== version) {
        throw new BadRequest(`The page was saved since you read it (now ${stored.pin}). Read it again with \`file artifact\`, keep their changes, and save from that. Nothing was published.`)
      }
      const plan = planArtifactSaveFromHtml(html, { body: stored.body, signals: stored.signals, comments: stored.comments })
      if (!plan.ok) refusal(plan)
      const tell = plan.signals.length ? await tellFor(context, stored.maker) : undefined
      const [change] = await signAll(context, [textChange(stored, plan.body, stored.pin, why ?? 'Claude saved a new version of the page.', now)])
      if (!eventFits(change)) refusal({ ok: false, reason: 'the page is too large to save as one event', bytes: plan.bytes, removed: plan.removed })
      const rest = await signAll(context, after(stored, plan, change.id, tell, now))
      published(await context.relay.publish(change), `the new version of "${stored.title ?? to}"`)
      await sendAll(context, rest, stored.title ?? to)
      // Said by its name, as a new save says it.
      const name = (await listFolderRecords(relayQuery(context))).find((f) => f.id === stored.team)?.name
      return answer(stored.title, to, name ?? stored.team, plan, false)
    }

    const folders = await listFolderRecords(relayQuery(context))
    const team = teamOf(folders, folderRef!)
    if (!team.hasState) throw new BadRequest(`${team.name ?? team.id} is not a team that lists files, so nothing can be saved in it. Nothing was published.`)
    const plan = planArtifactSaveFromHtml(html)
    if (!plan.ok) refusal(plan)
    const title = flagValue(args, 'title')?.trim() || plan.title?.trim()
    if (!title) throw new BadRequest('The page has no <title> or <h1>: give it one with --title. Nothing was published.')
    const summary = flagValue(args, 'summary')?.trim()
    const d = randomUUID()
    const address = `${KIND_NAMED_FILE}:${me}:${d}`
    const stored = { address, d, maker: me, team: team.id }
    const [root] = await signAll(context, [artifactRootEvent({ d, team: team.id, title, ...(summary ? { summary } : {}) }, now)])
    const [add, change] = await signAll(context, [
      buildFolderCommand(me, now, { folder: team.id, op: 'add', addresses: [address] }) as Unsigned,
      textChange(stored, plan.body, root.id, why ?? 'Claude saved this page from a conversation.', now + 1),
    ])
    if (!eventFits(change)) refusal({ ok: false, reason: 'the page is too large to save as one event', bytes: plan.bytes, removed: plan.removed })
    const rest = await signAll(context, after(stored, plan, change.id, undefined, now + 2))
    published(await context.relay.publish(root), `the Artifact "${title}"`)
    const listed = await context.relay.publish(add)
    if (!listed.ok) throw new BadRequest(`Saved "${title}" (${address}) but ${team.name ?? team.id} refused to list it: ${listed.reason ?? 'no reason given'}. Its text was not written.`)
    published(await context.relay.publish(change), `the text of "${title}" — the Artifact itself was saved, ${address}, without it`)
    await sendAll(context, rest, title)
    return answer(title, address, team.name ?? team.id, plan, true)
  },
}

/** The signals and comments a save makes, after its text change. */
export function after(stored: { address: string; d: string; team: string; maker: string }, plan: Extract<ArtifactSavePlan, { ok: true }>, pin: string, tell: string | undefined, at: number): Unsigned[] {
  const marks = plan.signals.map((signal) => {
    const mark = artifactSignalMark(signal, { d: randomUUID(), artifact: stored.d, team: stored.team, pin, ...(tell ? { tell } : {}) })
    return markHighlightEvent(mark, at) as Unsigned
  })
  const comments = plan.comments.map((comment, i) => passageComment(stored, comment.text, comment.tags, at + 1 + i))
  return [...marks, ...comments]
}

async function sendAll(context: AgentContext, events: SignedEvent[], title: string): Promise<void> {
  const refused: string[] = []
  for (const event of events) {
    const result = await context.relay.publish(event)
    if (!result.ok) refused.push(`${event.kind === KIND_COMMENT ? 'a comment' : 'a mark'}: ${result.reason ?? 'no reason given'}`)
  }
  if (refused.length) throw new BadRequest(`Saved "${title}", but the relay refused ${refused.length} of its marks and comments — ${refused.join('; ')}`)
}

function answer(title: string | undefined, address: string, team: string, plan: Extract<ArtifactSavePlan, { ok: true }>, created: boolean) {
  const out = leftOut(plan.removed)
  return {
    saved: { title, address, team, ...(created ? { new: true } : { version: true }) },
    marks: plan.signals.length,
    comments: plan.comments.length,
    leftOut: out,
    kb: Math.ceil(plan.bytes / 1000),
    say:
      `Saved "${title ?? 'the page'}" to ${team} in Leaf.` +
      (out.length ? ` Left out: ${out.join(', ')}.` : '') +
      ' Leaf will open it once it can show Claude’s pages; until then no app lists it, so give no link.',
  }
}

export const readArtifactCommand: AgentCommand = {
  name: 'artifact',
  summary: 'an Artifact’s page as stored, every block with its data-block id, and its version, for a new version',
  usage: 'artifact <30852:pubkey:d>',
  async run(context, args) {
    const address = args.positional[0]
    if (!address) throw new BadRequest('artifact needs the Artifact’s address, 30852:pubkey:d.')
    const stored = await readArtifact(context, address)
    return { title: stored.title, address, team: stored.team, version: stored.pin, html: stored.body, marks: stored.signals.length, comments: stored.comments.length }
  },
}
