/**
 * Ship's workspace, read the way any other app reads it — PER-21.
 *
 * Until PER-21 the agent folded Ship's events with a copy of Ship's own code
 * (`src/`), held to Ship by `diff -r` and a conformance fixture. Now the only
 * Ship-specific knowledge here is the two kinds that hold its objects; what a
 * project or an issue *says* comes from Ship's published manifest, folded by
 * `@estiva-app/interop` exactly as Peek folds it, and conversations come from
 * `@estiva-app/conversation` and interop's conversation reads, as `peek topic`
 * reads them. If the agent and Ship disagree about an object now, Ship's
 * manifest is what is wrong — which is how PER-21 found that a renamed issue's
 * title was never declared as folded (ship#231).
 *
 * The cost is three paged reads for the workspace (roots, their changes, the
 * authors' handler recommendations) and two per kind for the manifest, then a
 * pure projection (`projectEvents`). `resolveForeignObjects` would be the same
 * answer at about a hundred POSTs per command.
 */
import {
  contentFormatOf,
  conversationsOf,
  createProjectionCache,
  filesOf,
  folderOf,
  historyOf,
  issueMilestone,
  listFiles,
  milestonesOf,
  openFile,
  projectEvents,
  resolveManifest,
  TEXT_FIELD,
  threadsOf,
  type Archive,
  type FileChange,
  type FileFields,
  type FolderSummary,
  type ForeignObject,
  type Milestone,
  type ProjectionCache,
  type QueryFn,
  type ResolvedManifest,
  type Stage
} from '@estiva-app/interop'
import { decorationsOf, KIND_CHANGE, trustedTs, type EditFold } from '@estiva-app/conversation'
import { fileIdOf, relayFileReadsOf, type ContentFormat, type RelayFileReads, type SignedEvent } from '@estiva-app/protocol'
import type { AgentContext } from '../cli'
import { loadQuery, relayQuery } from '../act-on-file'
import { listsFile } from '../act-on-file'

/** The kinds Ship's objects are — what `ship` lists. Everything else is the manifest's. */
export const KIND = { PROJECT: 30850, ISSUE: 30851 } as const
/** NIP-89's handler recommendation: "for this kind, I use that app". */
const KIND_HANDLER_RECOMMENDATION = 31989

const tagValue = (event: SignedEvent, name: string) => event.tags.find((tag) => tag[0] === name)?.[1]

export { relayQuery }

/** One status vocabulary, as the manifest declares it. */
export interface Vocabulary {
  entries: readonly { value: string; label: string }[]
  /** The slot's `default` — what an object that never had a status change is. */
  fallback: string
}

export interface Project {
  addr: string
  id: string
  author: string
  createdAt: number
  title: string
  /** Its one-line summary (SPEC §6.12); absent when it has none. */
  summary?: string
  description: string
  /** The model `description` is written in (§13.4): a block document from Ship's editor, or marker text. */
  descriptionFormat?: ContentFormat
  /** The raw vocabulary value, as `set-project-status` takes it. */
  status: string
  /** What the status means, as every app counts it: the status slot's stage (EAC-3); absent for a word nothing reads. */
  stage?: Stage
  lead?: string
  /** The prefix of its issues' refs (SHI-4, SPEC §6.1), when it has one yet. */
  key?: string
  /** Archived itself or with its Folder — what the listings hide. */
  archived: boolean
  /** The archive in force: its own, or its Folder's with `with` naming the Folder. */
  archive?: Archive
  /** Its own archive only — what `archive --unarchive` can undo here. */
  ownArchive?: Archive
  /** The Folder the record names (`buzz-channel`, else `h`) — where changes to it are published. */
  contentFolder: string
  /** Its first record's id: the `prev` of each field's first change (SPEC §6.2). */
  rootId: string
  /**
   * Each field's current change, by field, when the file was read by its
   * fields (SPEC §6.13): what a change to that field follows. Absent from a
   * read of every change.
   */
  heads?: Record<string, string>
  /**
   * The text's current change, or the first record's id when it was never
   * changed — what `edit-project --description --version` takes back. Absent
   * when the text was not read: a list never carries it, so `description` is
   * then the record's seed, not the text.
   */
  version?: string
  /** Set by a `deleted` change (SPEC §6.5): who, and when in ms. A deleted project is read only by its id. */
  deleted?: { by: string; at: number }
  /**
   * Its plan: the milestones on its list, in order, numbered from 1, as
   * interop's `milestonesOf` reads them (TYPES `osnova.project` › Its
   * milestones). Empty for a project with none, whose issues list flat.
   * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-milestone-is-a-property-of-its-project-and-an-issue-names-the-one-it-is-in.md
   */
  milestones?: Milestone[]
}

/** The milestone an issue is in, and when it was put there: open issues are listed in that order. */
export interface IssueMilestone {
  id: string
  number: number
  name: string
  /** When its `milestone` field was set, ms. */
  since: number
}

export interface Issue {
  addr: string
  id: string
  author: string
  createdAt: number
  title: string
  /** Its one-line summary (SPEC §6.12); absent when it has none. */
  summary?: string
  description: string
  /** The model `description` is written in (§13.4): a block document from Ship's editor, or marker text. */
  descriptionFormat?: ContentFormat
  status: string
  /** As a project's: what the status means, as every app counts it (EAC-3). */
  stage?: Stage
  assignee?: string
  /** Ship's display key — absent until Ship numbers an issue somebody else filed. */
  ref?: string
  /** The project it is listed under, after any move. */
  projectAddr?: string
  /** The issue's own `h`: where its changes and its conversation are published. */
  folder: string
  /** Archived itself or with its project — what `ship issues` hides. */
  archived: boolean
  /** The archive in force: its own, or its project's with `with` naming the project. */
  archive?: Archive
  /** Its own archive only — what `archive --unarchive` can undo here. */
  ownArchive?: Archive
  /** When the status change that won was made, epoch ms — absent if it never changed. */
  statusChangedAt?: number
  /** As a project's: its first record's id. */
  rootId: string
  /** As a project's: each field's current change, when read by fields. */
  heads?: Record<string, string>
  /** As a project's: the text's current change when the text was read by fields. */
  version?: string
  /** As a project's (SPEC §6.5, ISS-7): who deleted it and when; a deleted issue is read only by its id. */
  deleted?: { by: string; at: number }
  /** The milestone of its current project it is in; absent for none, and for an id that project no longer lists. */
  milestone?: IssueMilestone
}

/**
 * Whether a file was read by its fields without its text (SPEC §6.13): its
 * `description` is then the record's seed, never something to print as its
 * text or to edit from.
 */
export const textUnread = (file: Pick<Project, 'heads' | 'version'>): boolean => file.heads !== undefined && file.version === undefined

/**
 * FOL-46's cascade, read and never written: an issue is archived with its
 * project, and a project with its Folder when every Folder that lists it is
 * archived — placed as Ship's sidebar places it, by the states that list it,
 * else by the Folder its record names. Ship's `archivesOf` reads the same.
 *
 * `folders` is `listFolders`' whole answer, archived ones included. Without
 * it only the project→issue half applies, which is what a read that never
 * listed Folders can honestly say.
 */
export function cascadeArchives(workspace: Pick<Workspace, 'projects' | 'issues'>, folders: readonly FolderSummary[] = []): void {
  for (const project of workspace.projects) {
    let archive = project.ownArchive
    if (!archive) {
      const listing = folders.filter((folder) => listsFile(folder, project.addr))
      const placed = listing.length ? listing : folders.filter((folder) => folder.id === project.contentFolder)
      // A record channel is archived "with" its own record; that is the project's own archive, already read.
      const archivedFolder =
        placed.length && placed.every((folder) => folder.archived && folder.archived.with !== project.addr) ? placed[0] : undefined
      if (archivedFolder?.archived) archive = { ...archivedFolder.archived, with: archivedFolder.channel ?? archivedFolder.id }
    }
    project.archive = archive
    project.archived = Boolean(archive)
  }
  const byAddr = new Map(workspace.projects.map((project) => [project.addr, project]))
  for (const issue of workspace.issues) {
    const project = issue.projectAddr ? byAddr.get(issue.projectAddr) : undefined
    issue.archive = issue.ownArchive ?? (project?.archive ? { ...project.archive, with: project.addr } : undefined)
    issue.archived = Boolean(issue.archive)
  }
}

/** One `kind:1851`, as written — the change stream is the activity feed. */
export interface Change {
  id: string
  author: string
  createdAt: number
  /** The `ts` tag in epoch ms, when the change carried one. */
  ts?: number
  /** The file as it is now: its current form's address (SPEC §6.15). */
  target: string
  /** The form the change was written on: another than `target` once the file has converted. */
  form: string
  field: string
  value: string
  note: string
  /** How `value` is written, when it is a text save — what prints it as text. */
  format: ContentFormat
}

/** One line of interop's `historyOf`, as `show` prints it. */
export function changeOf(line: FileChange): Change {
  const ts = Number.parseInt(tagValue(line.event, 'ts') ?? '', 10)
  return {
    id: line.id,
    author: line.pubkey,
    createdAt: line.event.created_at,
    ts: Number.isFinite(ts) ? ts : undefined,
    target: line.address,
    form: line.form,
    field: line.field,
    value: line.value,
    note: line.note,
    // The text's format, as the change names it; any other field's value is plain.
    format: line.format === undefined ? 'marker' : contentFormatOf(line.event),
  }
}

export interface Workspace {
  projects: Project[]
  issues: Issue[]
  /** Every file's history, as the shared read's `historyOf` counts it: oldest first in SPEC §6.3's order. */
  activity: Change[]
  vocab: { project: Vocabulary; issue: Vocabulary }
  /** The manifest each object was read through, by its author — what a write acts with. */
  manifestFor(addr: string): ResolvedManifest | undefined
  /** The projected objects themselves, by address — for interop calls that want one. */
  objects: Map<string, ForeignObject>
  /** Each file read by its fields, by address — what interop's milestone planners take. */
  fieldsOf(addr: string): FileFields | undefined
  cache: ProjectionCache
  /**
   * Whether this was read by fields (SPEC §6.13): `activity` then holds only
   * each field's current change, and a file's `description` is its text only
   * where `version` says it was read.
   */
  byFields: boolean
}

const pointerOf = (address: string) => {
  const [kind, pubkey, ...rest] = address.split(':')
  return { kind: Number(kind), pubkey, identifier: rest.join(':'), relays: [] as string[] }
}

/**
 * The manifest for every root, per author, as `resolveManifest` answers it —
 * without asking it once per author.
 *
 * `resolveManifest` reads the author's own `kind:31989` first and falls back to
 * the newest manifest claiming the kind, so for an author who recommends
 * nothing the answer depends on the kind alone. Production has no
 * recommendation for Ship's kinds at all (2026-10-02). So: one resolution per
 * kind shared by everybody who has none, asked for a key that recommends
 * nothing before the roots are in (APP-6); one read for every author's
 * recommendations; and a resolution of their own for anybody who has one.
 */
async function manifestsFor(roots: Promise<readonly SignedEvent[]> | readonly SignedEvent[], query: QueryFn, cache: ProjectionCache) {
  const kinds: number[] = [KIND.PROJECT, KIND.ISSUE]
  // Resolved even when no root of the kind exists yet: an identity filing its first project acts with it.
  const sharing = Promise.all(kinds.map((kind) => resolveManifest(pointerOf(`${kind}:${NOBODY}:`), query, cache)))
  sharing.catch(() => {}) // a refusal is met where it is awaited
  const authors = [...new Set((await roots).map((root) => root.pubkey))]
  const recommendations = authors.length
    ? await query([{ kinds: [KIND_HANDLER_RECOMMENDATION], authors, '#d': kinds.map(String) }])
    : []
  const recommends = new Set(recommendations.map((event) => `${tagValue(event, 'd')}:${event.pubkey}`))

  const resolved = new Map<string, ResolvedManifest | undefined>()
  // Side by side: each is a few round trips, and in sequence they were a second of `show` (APP-6).
  await Promise.all(
    [...recommends].map(async (key) => {
      const [kind, author] = key.split(':')
      resolved.set(`${kind}:${author}`, (await resolveManifest(pointerOf(`${kind}:${author}:`), query, cache)) ?? undefined)
    }),
  )
  const shared = new Map((await sharing).map((manifest, i) => [kinds[i], manifest ?? undefined]))
  return {
    of: (pointer: { kind: number; pubkey: string }) =>
      recommends.has(`${pointer.kind}:${pointer.pubkey}`) ? resolved.get(`${pointer.kind}:${pointer.pubkey}`) : shared.get(pointer.kind),
    /** What an author who recommends nothing reads a kind with — the workspace's vocabulary. */
    shared: (kind: number) => shared.get(kind),
    all: () => [...shared.values(), ...resolved.values()].filter((m): m is ResolvedManifest => m !== undefined),
  }
}

/** A key nobody holds, so `resolveManifest` finds no recommendation and answers for the kind alone. */
const NOBODY = '0'.repeat(64)

/** NIP-01's rule between two versions of one addressable event: later `created_at`, then the lower id. */
const newer = (a: SignedEvent, b: SignedEvent) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id)

/** A status vocabulary off the manifest's status slot for a kind. */
function vocabularyOf(resolved: ResolvedManifest | undefined, kind: number): Vocabulary {
  const spec = resolved?.manifest.projections?.[String(kind)]?.slots?.status as { map?: string; default?: string } | undefined
  const entries = (spec?.map && resolved?.manifest.vocabularies?.[spec.map]) || []
  return { entries: entries.map(({ value, label }) => ({ value, label })), fallback: spec?.default ?? entries[0]?.value ?? '' }
}

/** A slot's label back to the value it came from — the slot carries the label, a write takes the value. */
function rawStatus(object: ForeignObject, vocab: Vocabulary): string {
  const shown = object.slots.status?.value
  if (shown === undefined || shown === '') return vocab.fallback
  return vocab.entries.find((entry) => entry.label === shown)?.value ?? shown
}

const metaValue = (object: ForeignObject, field: string) => object.meta.find((slot) => slot.field === field)?.value || undefined

const NO_FILE_READS: RelayFileReads = { search: [] }
const fileReads = new WeakMap<AgentContext, { at: number; reads: Promise<RelayFileReads> }>()
/** How long a NIP-11 answer is trusted: an MCP server lives for days, and a relay's searched types rarely change. */
const FILE_READS_FOR_MS = 10 * 60_000

/**
 * Which file types the relay's NIP-11 says it finds by their words (SPEC
 * §6.13), asked again every ten minutes per connection. A relay that cannot
 * say searches none: a search then matches titles alone.
 */
export function fileReadsFor(context: AgentContext): Promise<RelayFileReads> {
  const held = fileReads.get(context)
  if (held && Date.now() - held.at < FILE_READS_FOR_MS) return held.reads
  const reads = Promise.resolve()
    .then(() => context.relay.info())
    .then(relayFileReadsOf, () => NO_FILE_READS)
  fileReads.set(context, { at: Date.now(), reads })
  return reads
}

/** The type a Ship kind is, as NIP-11 names it (TYPES.md). */
export const TYPE_OF: Record<number, string> = { [KIND.PROJECT]: 'osnova.project', [KIND.ISSUE]: 'osnova.issue' }

/**
 * Every Ship project and issue, folded through Ship's manifest.
 * `query` is the load's, when the workspace is read beside other reads of the same load (APP-2).
 *
 * By the list read (§6.13): each file's first record and its fields' current
 * changes, never the text and no deleted file — 4.7 MB for every project and
 * issue on 2 Nov where every change was 41 MB. `history` asks for every change
 * instead, for `activity`.
 */
export async function loadWorkspace(context: AgentContext, query: QueryFn = loadQuery(context), { history = false } = {}): Promise<Workspace> {
  const cache = createProjectionCache()
  if (!history) {
    const files = (await Promise.all([KIND.PROJECT, KIND.ISSUE].map((kind) => listFiles(query, { kinds: [kind] })))).flat()
    return foldFiles(files, query, cache, new Set())
  }
  // SPEC's change kind, which holds every file's archive, is asked beside the
  // roots rather than after the manifests: a Folder listing in the same load
  // asks its files' changes about two seconds in, and is answered from this
  // read only if it has been asked by then (APP-6). The read below joins it.
  const early = query([{ kinds: [KIND_CHANGE] }])
  early.catch(() => {}) // a refusal is met by the read below
  const roots = await readRoots(query)
  const manifests = await manifestsFor(roots, query, cache)
  const changes = await query([{ kinds: changeKindsOf(manifests) }])
  return foldWorkspace(roots, changes, manifests, cache)
}

/** Every Ship project and issue root — 903 were 2.7 MB on 28 Oct, against 41 MB of changes. */
export function readRoots(query: QueryFn): Promise<SignedEvent[]> {
  return query([{ kinds: [KIND.PROJECT, KIND.ISSUE] }])
}

/**
 * A reader of some Ship files, each folded exactly as {@link loadWorkspace}
 * folds it, from its own changes alone (APP-6). `roots` is
 * {@link readRoots}' answer; the manifests that fold them are asked for at
 * once, before the caller knows which files it wants. A call's answer holds
 * only the files it names, so a project's issues are only those named with it.
 * Each file's changes are asked once across calls: a later call asks only for
 * the files no earlier one named.
 */
export function filesReader(
  query: QueryFn,
  roots: Promise<readonly SignedEvent[]>,
  cache: ProjectionCache = createProjectionCache(),
): (addresses: readonly string[]) => Promise<Workspace> {
  const manifests = manifestsFor(roots, query, cache)
  manifests.catch(() => {}) // a refusal is met by the read that awaits it
  // Per change kind: the files asked for so far, and every read's answer.
  const asked = new Map<number, { files: Set<string>; reads: Promise<SignedEvent[]>[] }>()
  const changesTo = async (kind: number, wanted: Set<string>) => {
    const read = asked.get(kind) ?? { files: new Set<string>(), reads: [] }
    asked.set(kind, read)
    const unasked = [...wanted].filter((addr) => !read.files.has(addr))
    for (const addr of unasked) read.files.add(addr)
    if (unasked.length) read.reads.push(query([{ kinds: [kind], '#a': unasked }]))
    const seen = new Set<string>()
    // What the relay answers `#a` with: an event any of whose `a` names a wanted file.
    return (await Promise.all(read.reads))
      .flat()
      .filter((event) => !seen.has(event.id) && seen.add(event.id) && event.tags.some((t) => t[0] === 'a' && wanted.has(t[1])))
  }
  return async (addresses) => {
    const wanted = new Set(addresses)
    const theirs = (await roots).filter((root) => wanted.has(addressOf(root)))
    const byTarget = async (kinds: number[]) => (wanted.size ? (await Promise.all(kinds.map((kind) => changesTo(kind, wanted)))).flat() : [])
    // Each file's manifest as its own author resolves it, into the cache its conversation is read through next.
    const owners = [...new Set(theirs.map((root) => `${root.kind}:${root.pubkey}:`))]
    // The change kind is asked beside the manifests; one declaring another kind is read after.
    const [resolved, changes] = await Promise.all([
      manifests,
      byTarget([KIND_CHANGE]),
      ...owners.map((owner) => resolveManifest(pointerOf(owner), query, cache)),
    ])
    const more = await byTarget(changeKindsOf(resolved).filter((kind) => kind !== KIND_CHANGE))
    return foldWorkspace(theirs, [...changes, ...more], resolved, cache)
  }
}

/**
 * A reader of some Ship files by their fields (SPEC §6.13), the
 * {@link filesReader}: each named file's first record and its fields' current
 * changes, and none of its older ones. The files in `text` are opened with
 * their current text and `version`; any other's `description` is unread
 * ({@link textUnread}). A deleted file is read too, by its id, with `deleted`.
 */
export function fieldsReader(
  query: QueryFn,
  cache: ProjectionCache = createProjectionCache(),
): (addresses: readonly string[], text?: readonly string[]) => Promise<Workspace> {
  return async (addresses, text = []) => {
    const opened = new Set(text)
    const listed = new Map<number, string[]>()
    for (const address of new Set(addresses)) {
      if (opened.has(address)) continue
      const { kind, identifier } = pointerOf(address)
      listed.set(kind, [...(listed.get(kind) ?? []), identifier])
    }
    const owners = [...new Set([...addresses, ...opened].map((address) => `${pointerOf(address).kind}:${pointerOf(address).pubkey}:`))]
    const [lists, opens] = await Promise.all([
      Promise.all([...listed].map(([kind, ds]) => listFiles(query, { kinds: [kind], '#d': ds }))),
      Promise.all([...opened].map((address) => {
        const { kind, pubkey, identifier } = pointerOf(address)
        return openFile(query, { kind, pubkey, d: identifier }, { text: true })
      })),
      // Each file's manifest as its own author resolves it, into the cache its conversation is read through next.
      ...owners.map((owner) => resolveManifest(pointerOf(owner), query, cache)),
    ])
    const wanted = new Set([...addresses, ...opened])
    // `#d` names an id, not an author: keep only the files asked for.
    const files = [...lists.flat(), ...opens.flatMap((file) => (file ? [file] : []))].filter((file) => wanted.has(file.address))
    /*
      A deleted file is left out of this read even by its id (§6.13), and stays
      readable by its record and its changes (§6.5): those are read for it,
      every change, and folded by the same rule — text included.
    */
    const missing = [...wanted].filter((address) => !files.some((file) => file.address === address))
    if (missing.length) {
      const events = await query([
        ...missing.map((address) => ({ kinds: [pointerOf(address).kind], authors: [pointerOf(address).pubkey], '#d': [pointerOf(address).identifier] })),
        { kinds: [KIND_CHANGE], '#a': missing },
      ])
      for (const file of filesOf(events, { withText: true })) {
        if (!missing.includes(file.address)) continue
        files.push(file)
        opened.add(file.address)
      }
    }
    return foldFiles(files, query, cache, opened)
  }
}

async function foldFiles(files: readonly FileFields[], query: QueryFn, cache: ProjectionCache, withText: ReadonlySet<string>): Promise<Workspace> {
  const roots = files.map((file) => file.root)
  const manifests = await manifestsFor(roots, query, cache)
  const changes = files.flatMap((file) => file.events.filter((event) => event !== file.root))
  return foldWorkspace(roots, changes, manifests, cache, { files, withText })
}

const addressOf = (root: SignedEvent) => `${root.kind}:${root.pubkey}:${tagValue(root, 'd')}`

/** SPEC's change kind, and any other every manifest in play declares — Ship's is one kind for both. */
function changeKindsOf(manifests: Manifests): number[] {
  return [
    ...new Set([KIND_CHANGE, ...manifests.all().flatMap((resolved) => (resolved.manifest.records ? [resolved.manifest.records.changeKind] : []))]),
  ]
}

type Manifests = Awaited<ReturnType<typeof manifestsFor>>

function foldWorkspace(
  roots: readonly SignedEvent[],
  read: readonly SignedEvent[],
  manifests: Manifests,
  cache: ProjectionCache,
  /** When read by fields: each file as read, and the ones whose text was. */
  byFields?: { files: readonly FileFields[]; withText: ReadonlySet<string> },
): Workspace {
  const fileOf = new Map(byFields?.files.map((file) => [file.address, file]))
  const manifestOf = manifests.of
  // The changes to Ship's files: the change kind holds every app's.
  const shipKind = (target: string | undefined) =>
    target !== undefined && (target.startsWith(`${KIND.PROJECT}:`) || target.startsWith(`${KIND.ISSUE}:`))
  // A Ship file that converted keeps the changes written on its earlier forms, the convert's own
  // among them (SPEC §6.15): one names the file by its id in `O`, whatever type its `a` names.
  const shipIds = new Set(roots.map((root) => tagValue(root, 'd')))
  const ofShipFile = (event: SignedEvent) => {
    const a = tagValue(event, 'a')
    if (shipKind(a)) return true
    const id = a === undefined ? undefined : fileIdOf(a)
    return id !== undefined && tagValue(event, 'O') === id && shipIds.has(id)
  }
  const changes = read.filter(ofShipFile)
  // Each file by its fields: as listed, or folded from every change when the read was of every change.
  const fieldsByAddr = byFields ? fileOf : new Map(filesOf([...roots, ...changes]).map((file) => [file.address, file]))

  const objects = new Map(projectEvents([...roots, ...changes], manifestOf).map((object) => [object.address!, object]))
  // The version `projectEvents` folded, so the author, date and Folder printed are that version's.
  const rootOf = new Map<string, SignedEvent>()
  for (const root of roots) {
    const addr = `${root.kind}:${root.pubkey}:${tagValue(root, 'd')}`
    const held = rootOf.get(addr)
    if (!held || newer(root, held)) rootOf.set(addr, root)
  }
  const vocab = {
    project: vocabularyOf(manifests.shared(KIND.PROJECT), KIND.PROJECT),
    issue: vocabularyOf(manifests.shared(KIND.ISSUE), KIND.ISSUE),
  }
  // Each object's status label goes back to a value through its own manifest's vocabulary.
  const vocabOf = (root: SignedEvent) => {
    const resolved = manifestOf(root)
    return resolved === manifests.shared(root.kind) ? (root.kind === KIND.PROJECT ? vocab.project : vocab.issue) : vocabularyOf(resolved, root.kind)
  }

  const projects: Project[] = []
  const issues: Issue[] = []
  for (const [addr, object] of objects) {
    const root = rootOf.get(addr)!
    const file = fileOf.get(addr)
    const base = {
      addr,
      id: pointerOf(addr).identifier,
      author: root.pubkey,
      createdAt: root.created_at,
      title: object.slots.title?.value ?? '',
      // Every file kind's `subtitle` is its summary, built into interop (SPEC
      // §7.2, §6.12), so Ship's manifest need not declare it.
      summary: object.slots.subtitle?.value,
      description: object.slots.body?.value ?? '',
      descriptionFormat: object.slots.body?.format,
      rootId: root.id,
      ...(file
        ? {
            heads: Object.fromEntries(Object.entries(file.fields).map(([field, current]) => [field, current.id])),
            ...(byFields?.withText.has(addr) ? { version: file.fields[TEXT_FIELD]?.id ?? root.id } : {}),
          }
        : {}),
    }
    // SPEC §6.5: a file whose current `deleted` is `true`. Only an opened one can be: a list leaves it out.
    const deleted = file?.fields.deleted?.value === 'true' ? { by: file.fields.deleted.pubkey, at: file.fields.deleted.at } : undefined
    if (object.kind === KIND.PROJECT) {
      projects.push({
        ...base,
        status: rawStatus(object, vocabOf(root)),
        ...(object.slots.status?.stage ? { stage: object.slots.status.stage } : {}),
        lead: metaValue(object, 'lead'),
        key: metaValue(object, 'key'),
        archived: Boolean(object.archived),
        ownArchive: object.archived,
        contentFolder: folderOf(root) ?? '',
        ...(deleted ? { deleted } : {}),
      })
    } else {
      issues.push({
        ...base,
        status: rawStatus(object, vocabOf(root)),
        ...(object.slots.status?.stage ? { stage: object.slots.status.stage } : {}),
        assignee: metaValue(object, 'assignee'),
        ref: metaValue(object, 'ref'),
        projectAddr: object.parentRef || undefined,
        folder: tagValue(root, 'h') ?? '',
        archived: Boolean(object.archived),
        ownArchive: object.archived,
        ...(deleted ? { deleted } : {}),
      })
    }
  }
  cascadeArchives({ projects, issues })

  /*
    The plan, as interop reads it for every app (TYPES `osnova.project` › Its
    milestones): each project's milestones in order, and the milestone each
    issue is in only while its current project lists it.
    why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-milestone-is-a-property-of-its-project-and-an-issue-names-the-one-it-is-in.md
  */
  const projectFields = new Map<string, FileFields>()
  for (const project of projects) {
    const fields = fieldsByAddr.get(project.addr)
    if (!fields) continue
    projectFields.set(project.addr, fields)
    project.milestones = milestonesOf(fields)
  }
  for (const issue of issues) {
    const fields = fieldsByAddr.get(issue.addr)
    const project = issue.projectAddr ? projectFields.get(issue.projectAddr) : undefined
    const milestone = fields && project ? issueMilestone(fields, project) : undefined
    if (milestone) issue.milestone = { id: milestone.id, number: milestone.number, name: milestone.name, since: fields!.fields.milestone?.at ?? 0 }
  }

  /*
    The history is the shared read's `historyOf`, the one behind Ship's
    History panel, never rebuilt here (MOV-5): one line per field a change
    set, oldest first by SPEC §6.3, a change read twice listed once. A change
    to a file whose record is not held, one signed in another team or aimed
    at another file, and a summary or delete on a file naming no team are not
    in it (Miky, 21 Nov, on MOV-2).

    why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-keeps-every-change-for-good.md
  */
  const activity = historyOf([...roots, ...changes]).map(changeOf)

  /*
    When each issue reached the status it is in: the last change, in the fold's
    order, that set the value the fold settled on — so a later change the fold
    did not apply cannot move it. `ts` only when SPEC §6.2 trusts it (inside
    the event's own second); a back-dated `ts` would otherwise make an issue
    closed today read as closed weeks ago, and `/sweep` archives by this date.
  */
  const statusAt = new Map<string, number>()
  const current = new Map(issues.map((issue) => [issue.addr, issue.status]))
  for (const change of activity) {
    if (change.field !== 'status' || change.value !== current.get(change.target)) continue
    statusAt.set(change.target, changedAt(change))
  }
  for (const issue of issues) issue.statusChangedAt = statusAt.get(issue.addr)

  return {
    projects,
    issues,
    activity,
    vocab,
    manifestFor: (addr) => manifestOf(pointerOf(addr)),
    objects,
    cache,
    byFields: Boolean(byFields),
    fieldsOf: (addr) => fieldsByAddr.get(addr),
  }
}

/**
 * When a change was made, epoch ms: its `ts` only when SPEC §6.2 trusts it
 * (inside the event's own second, as the fold orders it), `created_at`
 * otherwise. A planted `ts` would back-date a change, or, past what a date
 * can hold, make the file unprintable.
 */
export const changedAt = (change: Pick<Change, 'ts' | 'createdAt'>): number =>
  change.ts !== undefined && Math.floor(change.ts / 1000) === change.createdAt ? change.ts : change.createdAt * 1000

/** One message of a conversation, as the agent prints it. */
export interface Message {
  id: string
  author: string
  body: string
  createdAt: number
  /** Epoch ms from the `ts` tag, when SPEC §6.2 lets a reader trust it. */
  ts?: number
  kind: number
  /** The event's own `h` — what a `kind:40003` naming it must carry. */
  folder?: string
}

export interface Conversation {
  id: string
  root: Message
  replies: Message[]
}

/** The most events one `#e` read of a chunk of conversations asks for. */
const THREAD_LIMIT = 1000

export const asMessage = (event: SignedEvent): Message => ({
  id: event.id,
  author: event.pubkey,
  body: event.content,
  createdAt: event.created_at,
  ts: trustedTs(event),
  kind: event.kind,
  folder: tagValue(event, 'h'),
})

/**
 * The conversations on some objects, as Peek's file page draws them — three
 * reads however many objects (`peek topic`'s read, for a set):
 *
 * 1. The roots: `conversationsOf`, the `#a` read, keeping only what SPEC §6.4
 *    calls a comment on the object — a message that merely names it is
 *    *Mentioned in*, not its discussion.
 * 2. Their events and direct replies by `#e` — `threadsOf`, because a reply's
 *    lowercase tags name its parent, not the object (NIP-22).
 * 3. What was done to each message — its edits (`decorationsOf`).
 */
export async function conversationsFor(
  context: AgentContext,
  workspace: Workspace,
  addresses: readonly string[],
): Promise<{ byObject: Map<string, Conversation[]>; edits: Record<string, EditFold> }> {
  const byObject = await threadsFor(relayQuery(context), workspace.cache, addresses.filter((addr) => workspace.objects.has(addr)))
  return { byObject, edits: await editsFor(context, byObject) }
}

/**
 * Reads 1 and 2 of {@link conversationsFor}, for files known by address alone:
 * `show` asks them beside the file's own changes, before anything is folded
 * (APP-6). Through the query and cache the files are read with, the manifest
 * that names the comment kinds is resolved once.
 */
export async function threadsFor(
  query: QueryFn,
  cache: ProjectionCache,
  addresses: readonly string[],
): Promise<Map<string, Conversation[]>> {
  // `conversationsOf` reads a file's identity and address only, and an address is a Ship file's identity.
  const objects = addresses.map((address) => ({ ref: address, address }) as ForeignObject)
  const byObject = new Map<string, Conversation[]>()
  if (objects.length === 0) return byObject

  const rootsByObject = await conversationsOf(objects, query, cache)
  const allRoots = [...new Set(Object.values(rootsByObject).flat().map((message) => message.id))]
  // One `#e` read per chunk of roots; the reference only selects the manifest's comment kinds.
  const roots: Record<string, SignedEvent> = {}
  const replies: Record<string, SignedEvent[]> = {}
  // `threadsOf` does not say when its limit cut the answer, so a chunk that comes
  // back full is split and read again rather than trusted.
  const read = async (chunk: string[]): Promise<void> => {
    const threads = await threadsOf(objects[0].address!, chunk, query, cache, THREAD_LIMIT)
    const answered = Object.values(threads.replies).reduce((sum, list) => sum + list.length, 0)
    if (answered >= THREAD_LIMIT && chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2)
      await read(chunk.slice(0, half))
      await read(chunk.slice(half))
      return
    }
    Object.assign(roots, threads.roots)
    for (const [id, list] of Object.entries(threads.replies)) replies[id] = list
  }
  for (let i = 0; i < allRoots.length; i += 100) await read(allRoots.slice(i, i + 100))

  for (const object of objects) {
    const ids = (rootsByObject[object.address!] ?? []).map((message) => message.id)
    byObject.set(
      object.address!,
      ids
        .filter((id) => roots[id])
        .map((id) => ({ id, root: asMessage(roots[id]), replies: (replies[id] ?? []).map(asMessage) }))
        // Newest conversation first, as `show` has always listed them.
        .sort((a, b) => (b.root.ts ?? b.root.createdAt * 1000) - (a.root.ts ?? a.root.createdAt * 1000)),
    )
  }
  return byObject
}

/** Read 3 of {@link conversationsFor}: each message's edits. */
export async function editsFor(context: AgentContext, byObject: Map<string, Conversation[]>): Promise<Record<string, EditFold>> {
  const messages = [...byObject.values()].flat().flatMap((thread) => [thread.root, ...thread.replies])
  const decorations = messages.length
    ? await decorationsOf(messages.map((message) => ({ id: message.id, at: message.createdAt, body: message.body })), relayQuery(context))
    : { byId: {} as Record<string, { edit?: EditFold }> }
  const edits: Record<string, EditFold> = {}
  for (const [id, decoration] of Object.entries(decorations.byId)) if (decoration.edit) edits[id] = decoration.edit
  return edits
}
