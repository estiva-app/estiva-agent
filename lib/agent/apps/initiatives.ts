/**
 * Which initiatives a file is in, and putting it in one or taking it out
 * (CLA-1). An initiative is the apps' word for a topic (`kind:30840`), and a
 * file is in one when the topic's own list names it: a `kind:1851` on the
 * topic setting `lists:<file id>`, filed in the topic's team (SPEC §6.14). It
 * is the protocol's act, not one an app declares, so it works for any file —
 * a project, an issue, a Leaf page, a Peek topic — and is what Ship's **Add
 * to initiative** writes (`store.setListedInTopic`), built by the same
 * interop calls. The file itself is not touched: listing grants nothing.
 *
 * The choices are Ship's picker's: interop's `addableTopics` over every topic
 * this key can read, in a team the relay lists for it, none archived — the
 * ones it is in first, then the rest.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-topic-keeps-its-own-list-of-files.md
 */
import {
  addableTopics,
  createProjectionCache,
  folderOf,
  isArchived,
  listFolderRecords,
  listsField,
  LISTED_FILE_KINDS,
  openFile,
  planListInTopic,
  planRemoveFromTopic,
  readTopics,
  resolveForeignRoots,
  topicsOfFile,
  writeChange,
  type ForeignObject,
  type ProjectionCache,
  type ReadTopic,
} from '@estiva-app/interop'
import { KIND_CHANGE } from '@estiva-app/conversation'
import { archiveOfFile, pointerOf, refused, relayQuery } from '../act-on-file'
import { BadRequest, type AgentCommand, type AgentContext } from '../cli'
import { fileLinkOf, fileOfLink, isLink } from '../links'
import { resolveMaybe, resolveOne, short } from '../resolve'

/** An initiative as a listing prints it. */
export interface InitiativeLine {
  title: string
  address: string
  url?: string
}

/** A topic's kind: what the apps call an initiative (TYPES.md). */
const KIND_TOPIC = 30840

/** What a topic is called in the apps when it has no title. */
const UNTITLED = 'Untitled initiative'

const idOf = (address: string) => address.split(':').slice(2).join(':')

async function lineOf(context: AgentContext, address: string, object: ForeignObject): Promise<InitiativeLine> {
  const title = object.slots.title?.value || UNTITLED
  return { title, address, url: await fileLinkOf(context, address, title, object.openUrl, object) }
}

/**
 * The initiatives that list a file, A–Z, as Ship's Topics line on a project or
 * an issue reads them (`readFileTopics`): the newest entry per topic, only
 * topics this key can read, each with its current title. `file` is the file's
 * id, the `d` of its address.
 */
export async function initiativesOf(context: AgentContext, file: string, cache?: ProjectionCache): Promise<(InitiativeLine & { archived?: true })[]> {
  const query = relayQuery(context)
  const listing = await topicsOfFile(query, file)
  if (listing.length === 0) return []
  const objects = await resolveForeignRoots(
    listing.map((topic) => topic.address),
    query,
    cache,
    { archivedWith: true },
  )
  const lines = await Promise.all(
    objects
      .filter((object) => object.address && !object.unreachable)
      .map(async (object) => ({ ...(await lineOf(context, object.address!, object)), ...(isArchived(object) ? { archived: true as const } : {}) })),
  )
  return lines.sort((a, b) => a.title.localeCompare(b.title))
}

/**
 * `show`'s line: the initiatives, or "none" said in words, so an empty answer is never read as an unread one.
 * Never rejects: a read that fails is said in the line, and the rest of `show` still prints.
 */
export async function printedInitiatives(context: AgentContext, file: string, cache?: ProjectionCache): Promise<InitiativeLine[] | string> {
  try {
    const lines = await initiativesOf(context, file, cache)
    return lines.length ? lines : 'none'
  } catch (error) {
    return `not read: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** What Add to initiative offers this key: yours first, then the rest (interop's `addableTopics`, as Ship's picker). */
async function choicesOf(context: AgentContext, cache: ProjectionCache): Promise<{ yours: ReadTopic[]; others: ReadTopic[] }> {
  const query = relayQuery(context)
  // The teams the relay lists for this key: where it takes the entry. Their records only, never their listings.
  const [read, teams] = await Promise.all([readTopics(query, context.signer.pubkey, { cache }), listFolderRecords(query)])
  return addableTopics(read, new Set(teams.map((team) => team.id)))
}

/** An initiative the add can name: where its entry is filed, and what it is called now. */
interface Offered {
  address: string
  folder: string
  title: string
  archived: boolean
}

/**
 * The initiatives an add can name, read lean (no lists, no following): the
 * one an address or id names, or every topic's current title when it is
 * named by its words. Only ones in a team the relay lists for this key, as
 * Add to initiative offers; an archived one is kept, to be refused by name.
 */
async function offeredFor(context: AgentContext, reference: string, cache: ProjectionCache): Promise<Offered[]> {
  const query = relayQuery(context)
  const named = /^30840:[0-9a-f]{64}:.+$/.test(reference.trim()) ? reference.trim() : undefined
  const id = !named && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference.trim()) ? reference.trim() : undefined
  // `relayQuery` pages every filter to its end, so every topic is read.
  const events = await query([named ? { kinds: [KIND_TOPIC], authors: [pointerOf(named).pubkey], '#d': [pointerOf(named).identifier] } : id ? { kinds: [KIND_TOPIC], '#d': [id] } : { kinds: [KIND_TOPIC] }])
  // One root per address: the later `created_at`, then the lower id (NIP-01, §6.3).
  const roots = new Map<string, (typeof events)[number]>()
  for (const event of events) {
    const address = `${event.kind}:${event.pubkey}:${event.tags.find((tag) => tag[0] === 'd')?.[1] ?? ''}`
    const held = roots.get(address)
    if (!held || event.created_at > held.created_at || (event.created_at === held.created_at && event.id < held.id)) roots.set(address, event)
  }
  if (roots.size === 0) return []
  const [objects, teams] = await Promise.all([resolveForeignRoots([...roots.keys()], query, cache, { archivedWith: true }), listFolderRecords(query)])
  const listedFor = new Set(teams.map((team) => team.id))
  return objects.flatMap((object) => {
    const root = object.address ? roots.get(object.address) : undefined
    const folder = root ? folderOf(root) : null
    if (!root || !folder || object.unreachable || !listedFor.has(folder)) return []
    return [{ address: object.address!, folder, title: object.slots.title?.value || UNTITLED, archived: isArchived(object) }]
  })
}

const BY_INITIATIVE = {
  noun: 'initiative',
  exact: (topic: { address: string; title: string }) => [topic.address, idOf(topic.address), topic.title],
  prefix: (topic: { address: string }) => [idOf(topic.address)],
  text: (topic: { title: string }) => topic.title,
  label: (topic: { address: string; title: string }) => `${short(idOf(topic.address))} ${topic.title}`,
  hint: 'Pass its title, the first 8 characters of its id, or its address, as `file initiatives` prints them.',
}

/** The file a command names: its address, checked to be a kind a topic lists. */
function listedFileArg(reference: string | undefined, command: string): string {
  if (!reference || !/^\d+:[0-9a-f]{64}:.+$/.test(reference)) {
    throw new BadRequest(`${command} needs the file's address, kind:pubkey:d, as \`ship show\`, \`file show\` and \`peek topics\` print it.`)
  }
  const kind = pointerOf(reference).kind
  if (!LISTED_FILE_KINDS.includes(kind)) {
    throw new BadRequest(`An initiative lists projects, issues, pages and topics; a kind:${kind} is none of those. Nothing was published.`)
  }
  return reference
}

export const initiativesCommand: AgentCommand = {
  name: 'initiatives',
  summary: 'the initiatives this key can add a file to, as Ship’s Add to initiative offers them: yours, then the others',
  usage: 'initiatives',
  async run(context) {
    const cache = createProjectionCache()
    const { yours, others } = await choicesOf(context, cache)
    const lines = (topics: ReadTopic[]) => Promise.all(topics.map((topic) => lineOf(context, topic.address, topic.object)))
    return { yours: await lines(yours), others: await lines(others) }
  },
}

export const addToInitiativeCommand: AgentCommand = {
  name: 'add-to-initiative',
  signs: [KIND_CHANGE],
  summary: 'put any file — a project, an issue, a page or a topic — in an initiative, or take it out with --remove, as Ship’s Add to initiative does',
  usage: 'add-to-initiative <kind:pubkey:d | app link> <initiative> [--remove]',
  async run(context, args) {
    const named = args.positional[0]
    const address = listedFileArg(isLink(named) ? await fileOfLink(context, named.trim()) : named, 'add-to-initiative')
    const reference = args.positional[1]
    if (!reference) throw new BadRequest(`add-to-initiative needs the initiative too. ${BY_INITIATIVE.hint}`)
    const listed = args.flags.remove !== true
    const file = idOf(address)
    const query = relayQuery(context)
    const cache = createProjectionCache()

    const [object] = await resolveForeignRoots([address], query, cache)
    if (!object || object.unreachable) throw new BadRequest(`Nothing readable at ${address}: no such file, or one in a team this key cannot read. Nothing was published.`)
    const fileTitle = object.slots.title?.value
    // Nothing is written about an archived file (PEEKM-8), itself or with a file above it: said for this act, not a comment's.
    if (await archiveOfFile(context, address, cache)) {
      throw new BadRequest(`${fileTitle ?? address} is archived, so it is not put in or taken out of an initiative. Unarchive it first. Nothing was published.`)
    }

    const current = await initiativesOf(context, file, cache)
    // Taken out of one it is in; put in one Add to initiative offers.
    const target = listed
      ? resolveOne(await offeredFor(context, reference, cache), reference, BY_INITIATIVE)
      : (() => {
          const found = resolveMaybe(current, reference, BY_INITIATIVE)
          if ('found' in found) return found.found
          if ('ambiguous' in found) throw new BadRequest(found.ambiguous)
          const listed = current.map((line) => line.title).join(', ')
          throw new BadRequest(`It is in no initiative "${reference}" names, so there is nothing to take out. ${listed ? `It is in: ${listed}.` : 'It is in none.'} Nothing was published.`)
        })()

    if (target.address === address) throw new BadRequest('An initiative cannot list itself. Nothing was published.')
    if ('archived' in target && target.archived) throw new BadRequest(`${target.title} is archived, so its list is read-only. Nothing was published.`)
    // A remove names one it is in (resolved from `current`), so only an add can find nothing to do.
    if (listed && current.some((line) => line.address === target.address)) {
      return {
        unchanged: { file: fileTitle ?? address, initiative: target.title },
        note: 'It is already in that initiative. Nothing was published.',
        initiatives: current.length ? current : 'none',
      }
    }

    // As Ship's `setListedInTopic`: the entry follows the file's current entry on this topic, or the topic's first record.
    const [kind, pubkey, ...d] = target.address.split(':')
    const pointer = { kind: Number(kind), pubkey: pubkey!, d: d.join(':') }
    const field = listsField(file)
    const opened = await openFile(query, pointer, { text: false })
    const folder = opened ? folderOf(opened.root) : null
    if (!opened || !folder) throw new BadRequest(`${target.title} could not be read just now, so nothing was changed. Try again.`)
    const topic = { address: target.address, folder }
    const plan = listed ? planListInTopic : planRemoveFromTopic
    const written = await writeChange({
      field,
      value: listed ? 'true' : 'false',
      prev: opened.fields[field]?.id ?? opened.root.id,
      build: (input) => plan(context.signer.pubkey, input.createdAtMs, { topic, file, prev: input.prev })[0]!,
      sign: (event) => context.signer.sign(event),
      publish: async (event) => {
        const result = await context.relay.publish(event)
        return { ok: result.ok, reason: result.reason, eventId: event.id }
      },
      query,
      current: async (asked) => (await openFile(query, pointer, { text: false }))?.fields[asked]?.event,
    })
    if (!written.ok) throw refused(`${listed ? 'putting' : 'taking'} ${fileTitle ?? address} ${listed ? 'in' : 'out of'} ${target.title}`, 'refused' in written ? written.refused : undefined)

    const after = await initiativesOf(context, file, cache)
    return {
      changed: { file: fileTitle ?? address, address, initiative: target.title, url: after.find((line) => line.address === target.address)?.url ?? (await fileLinkOf(context, target.address, target.title)) },
      listed,
      eventId: written.id,
      // Read back from the relay: what Ship's and Peek's lists now show.
      initiatives: after.length ? after : 'none',
    }
  },
}
