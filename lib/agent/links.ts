/**
 * How each link in a file's text draws, for the agent that reads it as text
 * (WBD-9). The text `show` prints is the text `--description` takes back, and
 * SPEC §13.3 *A description as text* gives a card no spelling, so a card and a
 * row print alike (a link on words prints as `[words](url)`, e0e3e907). This lists them
 * beside the text instead, by the readers' own rule: protocol's
 * `documentLineDraws` (§13.3 *A reference's card*, C22, C24), after
 * `linksAsReferences` has read each app URL as the file it names (§7.7), as
 * interop's `linkReader` answers it for every app (PEEKM-7).
 *
 * Generic rather than Ship's: a block document and an app URL are the
 * protocol's, and `file show` prints the same list for a Leaf page.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-link-on-words-counts-toward-the-card.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-lone-links-chip-menu-offers-row-or-card.md
 */
import {
  documentLineDraws,
  isFileId,
  linesOf,
  naddrToAddr,
  linksAsReferences,
  toRenderTree,
  urlRunsIn,
  valueOfReference,
  type ContentFormat,
  type RenderBlock,
} from '@estiva-app/protocol'
import {
  fileLinkWordsOf,
  filePathOf,
  KIND_BARE_FILE,
  KIND_NAMED_FILE,
  linkReader,
  linksIn,
  matchObjectUrl,
  MANIFEST_TTL_MS,
  MAX_LINKS_ASKED,
  readAllManifests,
  urlPatternsOf,
  type FileLinkWords,
  type LinkManifest,
  type LinkReader,
  type OwnPlace,
} from '@estiva-app/interop'
import { BadRequest, type AgentContext } from './cli'

/** One link as it draws: `chip` in a sentence, `row` or `card` alone on its line, `link` for words or a URL no app claims. */
export interface PrintedLink {
  /** The first words of the block it is in. */
  in: string
  draws: 'chip' | 'row' | 'card' | 'link'
  /** What it names: a file's address, a message's id, a person's npub — or the URL. */
  to: string
  /** A link on words: its words. */
  words?: string
  /** The URL as written, when it was one. */
  url?: string
  title?: string
  /** Alone on its line, naming something this key cannot read: the unreadable row. */
  unreadable?: true
}

type Manifests = () => Promise<readonly LinkManifest[]>

/** One per relay connection, the signed-in agent's: the MCP server holds one for its life, the CLI one per run. */
const byRelay = new WeakMap<object, Manifests>()

/**
 * The manifests of the apps the workspace added (SPEC §2.1), shared by every
 * reader and `addressesOfUrl` on one relay connection, and read again on the
 * first use after five minutes, as Leaf and Ship do: the MCP server lives for
 * days, and an app added or removed meanwhile counts from then on (ANE-3).
 * Never on a timer. When that re-read fails or finds nothing, the last list
 * answers and the next use asks again. With no list yet, a failed read is
 * forgotten, and so is an empty one (a relay still starting, a read before
 * sign-in, one without the workspace's list), as interop's reader forgets its own:
 * kept, every link would name nothing for the MCP server's life.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-app-counts-only-once-the-workspace-adds-it.md
 */
function manifestsOf(context: Pick<AgentContext, 'relay'>): Manifests {
  const held = byRelay.get(context.relay)
  if (held) return held
  let read: Promise<readonly LinkManifest[]> | null = null
  let readAt = 0
  let last: readonly LinkManifest[] = []
  const manifests = () => {
    if (read && Date.now() - readAt < MANIFEST_TTL_MS) return read
    readAt = Date.now()
    const forget = () => {
      if (read === asked) read = null
    }
    const asked: Promise<readonly LinkManifest[]> = readAllManifests((filters) => context.relay.queryAll(filters as never)).then(
      (found) => {
        if (found.length > 0) return (last = found)
        forget()
        return last
      },
      (error: unknown) => {
        forget()
        if (last.length > 0) return last
        throw error
      },
    )
    read = asked
    return asked
  }
  byRelay.set(context.relay, manifests)
  return manifests
}

/** NIP-29's relay-signed team metadata: a private team's carries `["private"]` (SPEC §7.3). */
const KIND_TEAM_METADATA = 39000

/** Each team's id and whether it is private, read once per relay connection and again when a file names a team it lacks. */
const teamsByRelay = new WeakMap<object, Promise<Map<string, boolean>>>()

function readTeams(context: Pick<AgentContext, 'relay'>): Promise<Map<string, boolean>> {
  const read = context.relay.queryAll([{ kinds: [KIND_TEAM_METADATA], limit: 1000 }]).then((events) => {
    const teams = new Map<string, boolean>()
    for (const event of events) {
      const id = event.tags.find((tag) => tag[0] === 'd')?.[1]
      if (!id) continue
      // Any one saying private counts: a title dropped by mistake costs nothing, one shown leaks.
      teams.set(id, teams.get(id) === true || event.tags.some((tag) => tag[0] === 'private'))
    }
    return teams
  })
  teamsByRelay.set(context.relay, read)
  read.catch(() => {
    if (teamsByRelay.get(context.relay) === read) teamsByRelay.delete(context.relay)
  })
  return read
}

async function isPrivateTeam(context: Pick<AgentContext, 'relay'>, team: string): Promise<boolean> {
  let teams = await (teamsByRelay.get(context.relay) ?? readTeams(context))
  // A team made since the read (the MCP server holds one for its life): read again once.
  if (!teams.has(team)) teams = await readTeams(context)
  // A team no listing shows (past its limit, or unreadable) counts as private: a link loses its title, never leaks it.
  return teams.get(team) ?? true
}

/** The team a file's root is in: its `h` (SPEC §3.1). */
async function teamOfFile(context: Pick<AgentContext, 'relay'>, address: string): Promise<string | undefined> {
  const [kind, pubkey, ...rest] = address.split(':')
  if (!/^\d+$/.test(kind ?? '') || !/^[0-9a-f]{64}$/.test(pubkey ?? '')) return undefined
  const [root] = await context.relay.queryAll([{ kinds: [Number(kind)], authors: [pubkey!], '#d': [rest.join(':')], limit: 1 }])
  return root?.tags.find((tag) => tag[0] === 'h')?.[1]
}

/**
 * Whether a file is inside a private team, so its link carries no title
 * (SPEC §7.7): its `h` names a team whose `kind:39000` says private. `where`
 * is the file's `scopedTo` when the caller holds it (an absent one: stored
 * globally, so no team's), else the root is read. A read that fails counts as
 * inside: the link without its title still opens the file.
 */
async function insideOf(context: Pick<AgentContext, 'relay'>, address: string, where?: { scopedTo?: string }): Promise<boolean> {
  try {
    const team = where ? where.scopedTo : await teamOfFile(context, address)
    return team ? await isPrivateTeam(context, team) : false
  } catch {
    return true
  }
}

/** The words and origins read off one manifest read, kept as long as that read is. */
const wordsOf = new WeakMap<readonly LinkManifest[], { words: FileLinkWords; origins: Map<string, string> }>()

/**
 * A file's link as Copy link gives it in Peek, Ship and Leaf (LIN-6): the
 * shared writer's `/<word>/<slug>-<d>`, or `/o/<naddr>` for a type with no
 * word, on the host of the app whose manifest declares that shape for the
 * kind — the file's own app. `fallback` (a manifest's `web` link, `openUrl`)
 * is printed only when no link can be written: an id no file can have, or no
 * app declaring an address for the kind.
 *
 * A file inside a private team gets no slug, whatever `title` says
 * (`insideOf`): pass `where` with its `scopedTo` when it is held, else its
 * root is read once.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-files-path-is-the-same-on-every-apps-host.md
 */
export async function fileLinkOf(
  context: Pick<AgentContext, 'relay'>,
  address: string,
  title?: string,
  fallback?: string,
  where?: { scopedTo?: string },
): Promise<string | undefined> {
  let manifests: readonly LinkManifest[]
  try {
    manifests = await manifestsOf(context)()
  } catch {
    return fallback
  }
  let held = wordsOf.get(manifests)
  if (!held) {
    held = { words: fileLinkWordsOf(manifests), origins: originsByShape(manifests) }
    wordsOf.set(manifests, held)
  }
  const path = filePathOf(address, held.words, title, { inside: title ? await insideOf(context, address, where) : false })
  if (path === null) return fallback
  const kind = address.slice(0, address.indexOf(':'))
  const word = path.startsWith('/o/') ? undefined : path.split('/')[1]
  const origin = (word && held.origins.get(`${kind}/${word}`)) || originOf(fallback) || held.origins.get(kind) || opener(held)
  return origin ? `${origin}${path}` : fallback
}

/**
 * Where each kind's addresses are served, newest owner first: `<kind>/<word>`
 * for the owner declaring that word, and `<kind>` for the first owner declaring
 * any address for it (the host a `/o/` link goes on when no `web` link says).
 * Only a kind's owner counts, as `fileLinkWordsOf` reads it (§7.7 rule 1): a
 * manifest claiming the kind by `k`, or, for the bare file no manifest may
 * claim, one that opens a file by its `naddr`. Any member can publish a
 * manifest, so one that only declares a path for somebody else's kind would
 * otherwise put its own host on the link the agent prints and pastes.
 */
function originsByShape(manifests: readonly LinkManifest[]): Map<string, string> {
  const origins = new Map<string, string>()
  const newestFirst = [...manifests].sort((a, b) => b.created_at - a.created_at || (a.id ?? '').localeCompare(b.id ?? ''))
  const owns = (manifest: LinkManifest, kind: number) =>
    kind === KIND_BARE_FILE
      ? contentOf(manifest)?.aspect === 'conversation' && manifest.tags.some((t) => t[0] === 'web' && t[2] === 'naddr')
      : manifest.tags.some((t) => t[0] === 'k' && t[1] === String(kind)) && contentOf(manifest)?.projections?.[String(kind)] !== undefined
  for (const manifest of newestFirst) {
    for (const { pattern, kind } of urlPatternsOf(manifest)) {
      const origin = originOf(pattern)
      if (kind === undefined || !origin || !owns(manifest, kind)) continue
      const word = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+\/([^/?#]+)\//i.exec(pattern)?.[1]
      if (word && !origins.has(`${kind}/${word}`)) origins.set(`${kind}/${word}`, origin)
      if (!origins.has(String(kind))) origins.set(String(kind), origin)
    }
  }
  return origins
}

/**
 * The host of the app that opens a bare file as a conversation (§7.8): where a
 * `/o/` link goes for a type no app declares an address for, since every app
 * answers `/o/` (§7.7 rule 3) and that one opens any file.
 */
function opener(held: { words: FileLinkWords; origins: Map<string, string> }): string | undefined {
  const word = held.words.byKind[KIND_BARE_FILE]
  return word ? held.origins.get(`${KIND_BARE_FILE}/${word}`) : undefined
}

/** What a manifest's content declares that ownership turns on: its aspect (§7.8) and the kinds it projects (§6.11). */
function contentOf(manifest: LinkManifest): { aspect?: unknown; projections?: Record<string, unknown> } | undefined {
  try {
    const parsed: unknown = JSON.parse(manifest.content)
    return parsed && typeof parsed === 'object' ? (parsed as { aspect?: unknown; projections?: Record<string, unknown> }) : undefined
  } catch {
    return undefined
  }
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

/**
 * What app links name, as every app reads them (interop's `linkReader`, §7.7,
 * PEEKM-7): the host and `<type>` against the published manifests' `urls`,
 * then one author for the `d`. The tags a comment or an edit earns come from it
 * too (`reader.tagsFor`).
 *
 * A new reader per command: a reader keeps every answer for its life, a link
 * that named nothing included, and the MCP server lives for days, so a file
 * created after its link was first asked would stay unnamed until a restart.
 */
export function linkReaderOf(context: Pick<AgentContext, 'relay'>): LinkReader {
  return linkReader({ query: (filters) => context.relay.queryAll(filters), manifests: manifestsOf(context) })
}

/**
 * The `a`, `q` and `part` tags a comment's body earns for what it links, by a
 * `nostr:` reference or an app link, as every app's comment box tags it (SPEC
 * §13.1, PEEKM-7), so the file a link names lists the comment under Mentioned
 * in. Never its own file, nor the comment it answers. An edit (`edit: true`)
 * carries the whole `a`/`q` set its new words earn and no `part`. On a send, a
 * link not answered within the reader's wait earns nothing and stays a link.
 * An edit with a link not answered is refused: it replaces the whole set, so
 * it would take the message off the file that link names.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-edit-says-what-the-message-links-now.md
 */
export async function commentLinkTags(context: Pick<AgentContext, 'relay'>, body: string, own: OwnPlace, options: { edit?: boolean } = {}): Promise<string[][]> {
  const reader = linkReaderOf(context)
  const tree = toRenderTree(body, 'marker')
  const tags = await reader.tagsFor(tree, own, options)
  if (options.edit && linksIn(tree).slice(0, MAX_LINKS_ASKED).some((url) => !reader.answered(url)))
    throw new BadRequest('A link in the new text could not be looked up, so the message was not edited: without it, the edit would take the message off the file that link names. Try again.')
  return tags
}

/** What an app URL names (§7.7), or undefined: the reader's answers, asked before drawing. */
export type LinkNames = (url: string) => string | undefined

/**
 * Every file an app URL could name (§7.7), as `kind:pubkey:d`, up to 10: none
 * when no app claims it or nothing readable holds its `d`, more than one when
 * two authors do — the caller says which. A link names nothing then
 * (`linkReader`); this asks a different question, for `file show <link>`.
 */
export async function addressesOfUrl(context: Pick<AgentContext, 'relay'>, url: string): Promise<string[]> {
  const manifests = await manifestsOf(context)()
  const hit = matchObjectUrl(url, manifests.flatMap((manifest) => urlPatternsOf(manifest)))
  if (!hit || hit.by === 'id') return []
  // A path on another app's host can read as several kinds (§7.7, LTX-6): ask under each — only
  // addressable ones, where a `d` is one file per author; a manifest anyone can publish names them.
  const isAddressable = (kind: number) => kind >= 30000 && kind < 40000
  const named = hit.kinds ?? (hit.kind === undefined ? undefined : [hit.kind])
  // A shape that names no kind asks the kinds its own manifest handles (§7.7), a named type's being the
  // named file's: the relay refuses a read that names no kind, and the link then named nobody's file.
  const handled = () =>
    manifests
      .filter((manifest) => matchObjectUrl(url, urlPatternsOf(manifest)))
      .flatMap((manifest) => manifest.tags.filter((tag) => tag[0] === 'k' && tag[1]).map((tag) => (/^\d+$/.test(tag[1]!) ? Number(tag[1]) : KIND_NAMED_FILE)))
  const kinds = [...new Set(named ?? handled())].filter(isAddressable)
  if (kinds.length === 0) return []
  const limit = 10
  const found = await context.relay.queryAll([{ '#d': [hit.identifier], limit, kinds }])
  const names = [...new Set(found.map((event) => `${event.kind}:${event.pubkey}:${hit.identifier}`))]
  // A full page can hide another holder behind newer events of one author: then it names none.
  return found.length >= limit && names.length === 1 ? [] : names
}

/**
 * The one file an app link names, as `kind:pubkey:d`, or a one-line refusal (ANA-2): what every
 * command that takes a file does with a link pasted in place of its address.
 */
export async function fileOfLink(context: Pick<AgentContext, 'relay'>, link: string): Promise<string> {
  // An `/o/<naddr>` link (LIN-6) names one author's file exactly; the command reads it and refuses it if unreadable.
  // Only the whole path, on a host an app that owns a kind declares (§7.7): never an naddr in a query, a fragment or on another host.
  let url: URL | undefined
  try {
    url = new URL(link)
  } catch {
    url = undefined
  }
  const naddr = url ? /^\/o\/(naddr1[02-9ac-hj-np-z]+)\/?$/.exec(url.pathname)?.[1] : undefined
  if (naddr && url && new Set(originsByShape(await manifestsOf(context)()).values()).has(url.origin)) {
    let address: string | undefined
    try {
      address = naddrToAddr(naddr)
    } catch {
      address = undefined
    }
    if (address && isFileId(address.split(':').slice(2).join(':'))) return address
  }
  const found = await addressesOfUrl(context, link)
  if (found.length === 1) return found[0]
  // A file's id names one file; two authors holding it names none, as `links` reads it.
  if (found.length > 1) throw new BadRequest(`${link} names more than one file, so it names none: ${found.join(', ')}.`)
  throw new BadRequest(`${link} is not a link to a file this key can read: no app's manifest declares it, or nothing readable holds its id. Pass the file's address, kind:pubkey:d, instead.`)
}

/** Whether a command's argument is a link rather than an address. */
export const isLink = (value: string | undefined): value is string => Boolean(value && /^https?:\/\//i.test(value.trim()))

/** A block as one line of words, for saying where a link is. */
function firstWords(block: RenderBlock): string {
  const words = (block.inline ?? []).map((run) => run.text).join('').replace(/\s+/g, ' ').trim()
  return words.length > 60 ? `${words.slice(0, 59)}…` : words || `[${block.type}]`
}

/**
 * Every link in a file's text, in order, as a reader draws it. `titleOf` says
 * what a value is called, where the caller already holds it; nothing is read
 * for a title alone.
 */
export async function printedLinks(
  context: Pick<AgentContext, 'relay'>,
  value: string,
  format: ContentFormat | undefined,
  titleOf?: (value: string) => string | undefined,
): Promise<PrintedLink[]> {
  if (!value) return []
  const read = toRenderTree(value, format ?? 'marker')
  const reader = linkReaderOf(context)
  // Every link the text names something by, asked before drawing; a read that failed fails the command.
  await reader.ask(linksIn(read))
  return drawnLinks(read, reader.known, titleOf)
}

/** {@link printedLinks} over a tree already read, with what its app URLs name. */
export function drawnLinks(read: RenderBlock[], names: LinkNames, titleOf: (value: string) => string | undefined = () => undefined): PrintedLink[] {
  const tree = linksAsReferences(read, names)
  const draws = documentLineDraws(tree, { resolveLink: names })
  const out: PrintedLink[] = []
  const add = (link: PrintedLink) => {
    const title = titleOf(link.to)
    out.push(title ? { ...link, title } : link)
  }
  const walk = (blocks: RenderBlock[]) => {
    for (const block of blocks) {
      const lines = draws.get(block)
      if (lines && block.type !== 'codeBlock') {
        const where = firstWords(block)
        linesOf(block).forEach((line, i) => {
          const drawn = lines[i]
          if (drawn?.draw === 'row' || drawn?.draw === 'card') {
            const url = 'url' in drawn ? drawn.url : undefined
            add({ in: where, draws: drawn.draw, to: drawn.value!, ...(url ? { url } : {}) })
            return
          }
          if (drawn?.draw === 'unreadable') {
            add({ in: where, draws: 'row', to: drawn.reference!, unreadable: true })
            return
          }
          for (const run of line) {
            if (run.marks.includes('code')) continue
            // An app URL read as the reference it names keeps the URL as its text.
            const url = run.reference && run.text !== run.reference ? run.text : undefined
            if (run.reference) add({ in: where, draws: 'chip', to: valueOfReference(run.reference) ?? personOf(run.reference), ...(url ? { url } : {}) })
            else if (run.href !== undefined) add({ in: where, draws: 'link', to: run.href, ...(run.text !== run.href ? { words: run.text } : {}) })
            else for (const { url: bare } of urlRunsIn(run.text)) add({ in: where, draws: 'link', to: bare })
          }
        })
      }
      if (block.children) walk(block.children)
    }
  }
  walk(tree)
  return out
}

/** A person's reference as their npub, the way `--mention` takes one. */
const personOf = (reference: string) => reference.replace(/^nostr:/i, '')
