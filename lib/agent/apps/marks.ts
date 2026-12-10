/**
 * Claude goes through a page and marks it (HIGH-5): `file blocks` reads a page's blocks by id, with the save they are
 * in and the highlights already marked from it; `file mark` writes one highlight from passages of it.
 *
 * A highlight marked from a page is a `kind:30852` (`osnova.highlight`) filed in the page's own team, its passages in
 * `sources`, with a word and no project and no status (SPEC §6.1). When the page was made by someone other than the
 * person this agent works for, the mark names them: it tells them, and places them on nothing.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-highlight-is-made-on-one-side-and-used-on-the-other-and-only-the-using-app-answers-for-itself.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-agents-mark-on-a-page-someone-else-made-names-them-and-places-them-on-nothing.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-run-you-started-tells-you-nothing-in-activity.md
 */
import { randomUUID } from 'node:crypto'
import { openFile, TEXT_FIELD, textOf as textOfEvent } from '@estiva-app/interop'
import {
  BLOCK_DOCUMENT_FORMAT,
  blockRunOf,
  inlineTextOf,
  markHighlightEvent,
  parseBlockDocument,
  parseProfile,
  passagesOf,
  quoteOf,
  selectionAnchorTags,
  type Block,
  type BlockDocument,
  type Passage,
  type Quote,
  type SignedEvent,
} from '@estiva-app/protocol'
import { KIND_CHANGE } from '@estiva-app/conversation'
import { folderOfFile, pointerOf, published, relayQuery } from '../act-on-file'
import { BadRequest, flagValue, type AgentCommand, type AgentContext } from '../cli'
import { fileOfLink, isLink } from '../links'

/** A page by its address or its link, as every `file` command takes one. */
async function fileArg(context: AgentContext, args: { positional: string[] }, command: string): Promise<string> {
  const given = args.positional[0]
  if (isLink(given)) return fileOfLink(context, given.trim())
  if (!given || !/^\d+:[0-9a-f]{64}:[^\s]+$/.test(given)) throw new BadRequest(`${command} needs a page's address, kind:pubkey:d, or its link.`)
  return given
}

const KIND_HIGHLIGHT = 30852
const HIGHLIGHT = 'osnova.highlight'
const WORDS = ['decision', 'update', 'insight', 'concern', 'question', 'blocker', 'todo'] as const

/** Every block that holds words, in order, by id: a list's items and a callout's lines included. */
export function blocksOfDocument(doc: BlockDocument): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = []
  const walk = (blocks: Block[]) => {
    for (const block of blocks) {
      const content = Array.isArray(block.content) ? block.content : []
      const holdsBlocks = content.some((c) => (c as { type?: string }).type !== 'text')
      if (holdsBlocks) walk(content as Block[])
      else if (typeof block.id === 'string' && block.id) out.push({ id: block.id, text: inlineTextOf(block) })
    }
  }
  walk(doc.content)
  return out
}

/** One passage as the skill names it: blocks by id, and the exact words (`words`, and `end` when it crosses blocks). */
export interface PassageAsked {
  blocks: string[]
  words?: string
  end?: string
}

/**
 * The passage a selection of these words makes, pinned to `pin`, as Leaf's Mark makes one: the block run and, unless
 * whole blocks are marked, the quote (§13.6). Words not found exactly in their block are refused, never guessed.
 */
export function passageOf(doc: BlockDocument, pin: string, asked: PassageAsked): Passage {
  const ids = asked.blocks
  if (!Array.isArray(ids) || ids.length === 0) throw new BadRequest('a passage names its blocks by id, as `file blocks` prints them.')
  const text = new Map(blocksOfDocument(doc).map((b) => [b.id, b.text]))
  for (const id of ids) if (!text.has(id)) throw new BadRequest(`block ${id} is not in the page as it is saved now. Read it again with \`file blocks\`.`)
  if (asked.words === undefined) {
    if (asked.end !== undefined) throw new BadRequest('a passage with `end` gives `words` too: where it starts.')
    return { blocks: blockRunOf({ tags: selectionAnchorTags(doc, ids) })!, pin }
  }
  const first = text.get(ids[0])!
  const last = text.get(ids[ids.length - 1])!
  const at = first.indexOf(asked.words)
  if (!asked.words || at === -1) throw new BadRequest(`"${clip(asked.words)}" is not in block ${ids[0]} word for word. Quote the stored text exactly, transcription mistakes included.`)
  let endOffset: number
  if (ids.length === 1 && asked.end === undefined) endOffset = at + asked.words.length
  else {
    if (asked.end === undefined) throw new BadRequest('a passage across blocks gives `end`: its last words in its last block.')
    const from = ids.length === 1 ? at + asked.words.length : 0
    const e = last.indexOf(asked.end, from)
    if (!asked.end || e === -1) throw new BadRequest(`"${clip(asked.end)}" is not in block ${ids[ids.length - 1]} word for word.`)
    endOffset = e + asked.end.length
  }
  const tags = selectionAnchorTags(doc, ids, { start: { block: ids[0], offset: at }, end: { block: ids[ids.length - 1], offset: endOffset } })
  const quote = quoteOf({ tags })
  return { blocks: blockRunOf({ tags })!, pin, ...(quote ? { quote } : {}) }
}

const clip = (words: string | undefined) => ((words ?? '').length > 60 ? `${words!.slice(0, 59)}…` : (words ?? ''))

/** A highlight already marked from the page, as the run reads it to mark no passage twice. */
export interface MarkedHighlight {
  address: string
  title?: string
  word?: string
  by: string
  passages: Passage[]
}

/**
 * The highlights marked from a page (`#o`, §6.1), each with its passages as they stand now: the `sources` field's
 * current value, else the first record's. A deleted one is left out, so its passage may be marked again; one no person
 * touched for 30 days is kept, since it is still on the page (fading is for reading highlights as context, not this).
 */
export function foldMarked(roots: readonly SignedEvent[], changes: readonly SignedEvent[]): MarkedHighlight[] {
  const out: MarkedHighlight[] = []
  for (const root of roots) {
    if (root.kind !== KIND_HIGHLIGHT || !root.tags.some((t) => t[0] === 'k' && t[1] === HIGHLIGHT)) continue
    const d = root.tags.find((t) => t[0] === 'd')?.[1]
    if (!d) continue
    const address = `${KIND_HIGHLIGHT}:${root.pubkey}:${d}`
    const latest = new Map<string, { ts: number; value: string }>()
    for (const change of changes) {
      if (change.kind !== KIND_CHANGE || change.tags.find((t) => t[0] === 'a')?.[1] !== address) continue
      const field = change.tags.find((t) => t[0] === 'field')?.[1]
      const value = change.tags.find((t) => t[0] === 'value')?.[1]
      if (!field || value === undefined) continue
      const ts = Number(change.tags.find((t) => t[0] === 'ts')?.[1] ?? change.created_at * 1000)
      const held = latest.get(field)
      if (!held || ts > held.ts) latest.set(field, { ts, value })
    }
    if (latest.get('deleted')?.value === 'true') continue
    const first = (field: string) => root.tags.find((t) => t[0] === 'set' && t[1] === field)?.[2]
    const sources = latest.get('sources')?.value ?? first('sources')
    const passages = sources ? passagesOf(sources) : undefined
    if (!passages) continue
    out.push({ address, title: latest.get('title')?.value ?? first('title'), word: latest.get('word')?.value ?? first('word'), by: root.pubkey, passages })
  }
  return out
}

/** The words a passage marks in its blocks, as one string to compare (whole blocks: every block's text). */
function wordsIn(passage: Passage, text: Map<string, string>): string {
  if ('comment' in passage) return ''
  if (!passage.quote) return passage.blocks.map((id) => text.get(id) ?? '').join('\n')
  return [passage.quote.start, passage.quote.end].filter(Boolean).join(' … ')
}

/**
 * Whether two passages mark the same words: they share a block, and one's words hold the other's start, or either is
 * whole blocks. So a second run never marks a passage again, while a different sentence of the same long turn may be.
 */
export function samePassage(a: Passage, b: Passage, text: Map<string, string>): boolean {
  if ('comment' in a || 'comment' in b) return false
  if (!a.blocks.some((id) => b.blocks.includes(id))) return false
  if (!a.quote || !b.quote) return true
  const wa = wordsIn(a, text)
  const wb = wordsIn(b, text)
  return wa.includes(b.quote.start.slice(0, 40)) || wb.includes(a.quote.start.slice(0, 40))
}

export interface Page {
  address: string
  d: string
  team: string
  pin: string
  doc: BlockDocument
  title?: string
  maker: string
}

export async function readPage(context: AgentContext, address: string): Promise<Page> {
  const pointer = pointerOf(address)
  const query = relayQuery(context)
  const [opened, team] = await Promise.all([openFile(query, { kind: pointer.kind, pubkey: pointer.pubkey, d: pointer.identifier }, { text: true }), folderOfFile(context, address)])
  if (!opened || !team) throw new BadRequest(`Nothing readable at ${address}: no such page, or one in a team this key cannot read.`)
  // The save the text stands at: its current change, or the first record when it never changed (§6.1).
  const field = opened.fields[TEXT_FIELD]
  const text = field ? { value: field.value, format: field.format } : textOfEvent(opened.root as SignedEvent)
  const pin = field?.id ?? opened.root.id
  if (!text?.value || text.format !== BLOCK_DOCUMENT_FORMAT) throw new BadRequest(`${address} has no block text to mark: only a page saved as blocks (a Leaf document) can be marked.`)
  const title = opened.fields.title?.value ?? opened.root.tags.find((t) => t[0] === 'title')?.[1]
  return { address, d: pointer.identifier, team, pin, doc: parseBlockDocument(text.value), title, maker: pointer.pubkey }
}

export async function readMarked(context: AgentContext, page: Page): Promise<MarkedHighlight[]> {
  const query = relayQuery(context)
  const roots = await query([{ kinds: [KIND_HIGHLIGHT], '#k': [HIGHLIGHT], '#o': [page.d] }])
  if (roots.length === 0) return []
  const addresses = roots.map((r) => `${KIND_HIGHLIGHT}:${r.pubkey}:${r.tags.find((t) => t[0] === 'd')?.[1]}`)
  const changes = await query([{ kinds: [KIND_CHANGE], '#a': addresses }])
  return foldMarked(roots as SignedEvent[], changes as SignedEvent[])
}

/**
 * Whom a mark on this page tells (SPEC §6.1): whoever made it, or the person the agent that made it works for; nobody
 * when that is the person this agent works for (a run you started tells you nothing), or when it is unknown.
 */
export function tellOf(maker: string, makerProfile: SignedEvent | undefined, me: string, myOwner: string | undefined): string | undefined {
  const owner = makerProfile ? parseProfile(makerProfile)?.owner : undefined
  const person = owner ?? maker
  if (person === me || person === myOwner) return undefined
  return person
}

export const blocksCommand: AgentCommand = {
  name: 'blocks',
  summary: 'a page’s blocks by id with the save they are in, and the signals already marked from it, for `file mark`',
  usage: 'blocks <kind:pubkey:d | app link>',
  async run(context, args) {
    const page = await readPage(context, await fileArg(context, args, 'blocks'))
    const blocks = blocksOfDocument(page.doc)
    const text = new Map(blocks.map((b) => [b.id, b.text]))
    const marked = await readMarked(context, page)
    return {
      title: page.title,
      address: page.address,
      // The save the blocks are in: every passage `file mark` writes is pinned to it.
      pin: page.pin,
      blocks: blocks.filter((b) => b.text.trim()),
      marked: marked.map((h) => ({
        address: h.address,
        word: h.word ?? 'signal',
        title: h.title,
        byThisAgent: h.by === context.signer.pubkey,
        passages: h.passages.map((p) => ('comment' in p ? { comment: p.comment } : { blocks: p.blocks, words: wordsIn(p, text) })),
      })),
    }
  },
}

export const markCommand: AgentCommand = {
  name: 'mark',
  signs: [KIND_HIGHLIGHT],
  summary: 'mark passages of a page as one signal with a word and no project, pinned to the save `file blocks` printed',
  usage: 'mark <kind:pubkey:d | app link> --pin <from blocks> --word <decision|update|insight|concern|question|blocker|todo> --title "..." --passages \'[{"blocks":["id"],"words":"exact words"}]\'',
  async run(context, args) {
    const address = await fileArg(context, args, 'mark')
    const pinAsked = flagValue(args, 'pin')
    const word = flagValue(args, 'word')
    const title = flagValue(args, 'title')?.trim()
    const raw = flagValue(args, 'passages')
    if (!pinAsked) throw new BadRequest('mark needs --pin, the save `file blocks` printed, so the passages point at the words you read. Nothing was published.')
    if (!word || !(WORDS as readonly string[]).includes(word)) throw new BadRequest(`mark needs --word, one of ${WORDS.join(', ')}. Nothing was published.`)
    if (!title) throw new BadRequest('mark needs --title: what it says, in one plain line. Nothing was published.')
    let asked: PassageAsked[]
    try {
      asked = JSON.parse(raw ?? '')
    } catch {
      throw new BadRequest('mark needs --passages, a JSON list of {"blocks": [...], "words": "...", "end": "..."}. Nothing was published.')
    }
    if (!Array.isArray(asked) || asked.length === 0) throw new BadRequest('--passages lists one passage or more. Nothing was published.')

    const page = await readPage(context, address)
    if (page.pin !== pinAsked) {
      throw new BadRequest(`The page was saved since you read it (now ${page.pin}). Read it again with \`file blocks\` and mark from that. Nothing was published.`)
    }
    const passages = asked.map((p) => passageOf(page.doc, page.pin, p))
    const text = new Map(blocksOfDocument(page.doc).map((b) => [b.id, b.text]))
    if (passages.some((p, i) => passages.slice(0, i).some((q) => samePassage(q, p, text)))) {
      throw new BadRequest('Two of these passages mark the same words: a signal names each passage once. Nothing was published.')
    }
    const marked = await readMarked(context, page)
    for (const passage of passages) {
      const held = marked.find((h) => h.passages.some((p) => samePassage(p, passage, text)))
      if (held) throw new BadRequest(`That passage is already marked: "${held.title ?? held.word}" (${held.address}). A run marks a passage once. Nothing was published.`)
    }

    const me = context.signer.pubkey
    // Without Estiva ID's word on whom this agent works for, a page they made cannot be told from anyone's: refuse
    // rather than tell a person about their own run, or tell nobody whose page it is.
    if (!context.owner?.()) {
      throw new BadRequest('This key carries no owner from Estiva ID, so whom a mark should tell cannot be known. Sign in again, then mark. Nothing was published.')
    }
    const [profile] = page.maker === me ? [] : ((await context.relay.queryAll([{ kinds: [0], authors: [page.maker] }] as never)) as SignedEvent[]).sort((a, b) => b.created_at - a.created_at)
    const tell = tellOf(page.maker, profile, me, context.owner?.())
    const d = randomUUID()
    const built = markHighlightEvent({ d, team: page.team, title, word, sources: { file: page.d, passages }, ...(tell ? { tell } : {}) }, Date.now())
    const signed = await context.signer.sign({ ...built, pubkey: me })
    published(await context.relay.publish(signed), `the signal "${title}"`)
    return {
      marked: { address: `${KIND_HIGHLIGHT}:${me}:${d}`, word, title, passages: passages.map((p) => ('comment' in p ? p : { blocks: p.blocks, ...(p.quote ? { quote: p.quote as Quote } : {}) })) },
      ...(tell ? { tells: tell } : {}),
      eventId: signed.id,
    }
  },
}
