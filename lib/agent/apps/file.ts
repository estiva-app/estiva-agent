/**
 * Any file, by its address — whichever app it belongs to (SUM-8, c1ba8058).
 *
 * Ship's issues and projects and Peek's topics have verbs of their own, found
 * by title. A file of an app with no module here — a Leaf document — had no way
 * to be written at all, so these take the address and ask the file's own
 * manifest how (§7.3), the way Peek's `applyActionAsViewer` does for any kind.
 * They name no kind and no app: a new app's files take a summary, a text and
 * comments with nothing added here, and `create` finds the type by the noun its
 * own app's manifest gives it ("document").
 *
 * The text is the same block round-trip as `ship edit-*` (AGE-8,
 * `descriptions.ts`): `show` prints it one chunk per block, and `describe`
 * applies the text it is given back so every unchanged block keeps its id and
 * the comments anchored to it stay attached (§13.6). The comments are the
 * file's conversation, read and answered as Peek's are (`conversation.ts`).
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/claude-learns-each-app-from-its-manifest.md
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  buildActionEvents,
  createProjectionCache,
  actionAppliesTo,
  fieldsSetBy,
  KIND_CHANNEL_METADATA,
  listFolderRecords,
  openFile,
  TEXT_FIELD,
  textOf as textOfEvent,
  resolveActingManifest,
  resolveForeignObject,
  resolveManifest,
  type ActionTarget,
  type FolderRecord,
  type ForeignObject,
  type ProjectionCache,
  type ResolvedManifest,
} from '@estiva-app/interop'
import {
  addrToNaddr,
  BLOCK_DOCUMENT_FORMAT,
  CONTENT_FORMAT_TAG,
  attachmentsInDocument,
  buildResolution,
  changeTypeOf,
  imetaTag,
  inlineTextOf,
  KIND,
  MAX_RATIONALE_BYTES,
  resolveCommentAnchor,
  type Block,
  type ContentFormat,
} from '@estiva-app/protocol'
import { KIND_CHANGE } from '@estiva-app/conversation'
import { actOnFile, archiveOfFile, folderOfFile, pointerOf, published, refuseIfArchived, relayQuery } from '../act-on-file'
import { describePlacing, uploadFiles } from '../attachments'
import { BadRequest, flagValue, refuseUnsignable, type AgentApp, type AgentContext, type ParsedArgs } from '../cli'
import { edited, findThread, readConversation, replyToOf, type Conversation } from '../conversation'
import { descriptionText, formatName } from '../descriptions'
import { fileLinkOf, fileOfLink, isLink, printedLinks } from '../links'
import { askedToMentionInText, fileText, mentionedKeys, NO_MENTIONS, planMentionAdds, publishMentionAdds, relayMembers, withMentions } from '../mentions'
import { profilesOf } from '../profiles'
import { resolveOne } from '../resolve'
import { actCommand } from './act'
import { addToInitiativeCommand, initiativesCommand, printedInitiatives } from './initiatives'
import { blocksCommand, markCommand } from './marks'
import { readArtifactCommand, saveArtifactCommand } from './artifact'
import { summaryAction, summaryRoute, summaryText, summaryWarning } from '../summary'
import { mergedLine, textAsks } from '../text-merge'

/** `kind:pubkey:d`, the one handle every app's file has. A title would be one app's lookup. */
const ADDRESS = /^\d+:[0-9a-f]{64}:[^\s]+$/

/** A Folder's own record, its name included (§3.2). */
const KIND_FOLDER = 39000

type Manifest = ResolvedManifest['manifest']

/** The action that sets a file's text (`field: description`) on this file, if its manifest declares one. */
const describeAction = (manifest: Manifest, target: ActionTarget) =>
  manifest.actions?.find((action) => action.emits?.field === 'description' && actionAppliesTo(action, target))?.id

/** The action that comments on this file: the one emitting a comment on its address (§6.4). */
const commentAction = (manifest: Manifest, target: ActionTarget) =>
  manifest.actions?.find((action) => action.emits?.kind === KIND.COMMENT && actionAppliesTo(action, target))?.id

/** The action that archives this file, or brings it back: the one setting `archived` (FOL-46). */
const archiveAction = (manifest: Manifest, target: ActionTarget) =>
  manifest.actions?.find((action) => action.emits?.field === 'archived' && actionAppliesTo(action, target))?.id

/** A file above another, by the title a person knows it by — or "its team" when it is a team, named by its channel. */
async function nameOf(context: AgentContext, address: string, cache: ProjectionCache): Promise<string> {
  if (!ADDRESS.test(address)) return 'its team'
  const above = await resolveForeignObject(addrToNaddr(address), relayQuery(context), async () => ({}), undefined, cache).catch(() => undefined)
  const title = above?.slots.title?.value
  return title ? `“${title}”` : address
}

function addressArg(args: { positional: string[] }, command: string): string {
  const address = args.positional[0]
  if (!address || !ADDRESS.test(address)) {
    throw new BadRequest(`${command} needs a file's address, kind:pubkey:d, as \`file create\`, \`ship show\` and \`peek topics\` print it.`)
  }
  return address
}

/**
 * A comment on any file by its address, or a reply in one of its threads (`--reply`), with the
 * file's own manifest's `comment` action: `file comment`, and `ship comment` on a To-do (CLA-4).
 */
export async function commentOnFile(context: AgentContext, address: string, args: ParsedArgs) {
  const text = flagValue(args, 'body')
  if (!text) throw new BadRequest('comment needs --body.')
  const mention = flagValue(args, 'mention')
  const mentioned = mention === undefined ? [] : await mentionedKeys(mention, { relayUrl: context.relayUrl, members: () => relayMembers(context) })
  const body = withMentions(text, mentioned)

  const cache = createProjectionCache()
  const file = await readFile(context, address, cache)
  const title = file.slots.title?.value ?? address
  await refuseIfArchived(context, address, await archiveOfFile(context, address, cache), cache)
  const replyRef = flagValue(args, 'reply')
  let thread: Conversation | undefined
  if (replyRef !== undefined) {
    const { conversations, edits } = await readConversation(context, { address }, cache)
    if (!conversations.length) throw new BadRequest(`${title} has no comments to reply to. Nothing was published.`)
    thread = findThread(
      conversations.map((conversation) => ({ id: conversation.root.id, opening: edited(edits, conversation.root).body, conversation })),
      replyRef,
    ).conversation
  }

  /*
    A reply always answers the thread's opening comment, and copies its
    place — its blocks and quoted words — so the thread keeps its place on
    the page if that comment is deleted. Leaf's and Peek's panes read one
    level, so a reply to a reply would be on no page.
  */
  // Uploaded before the comment names them: the relay refuses a comment naming a file it does not hold.
  const attach = flagValue(args, 'attach')
  const files = attach === undefined ? [] : await uploadFiles(context, attach)
  const result = await actOnFile(context, { address, title }, commentAction, body, KIND.COMMENT, thread ? replyToOf(thread.root) : undefined, undefined, undefined, files)
  published(result, thread ? `a reply on ${title}` : `a comment on ${title}`)
  return {
    [thread ? 'repliedTo' : 'commented']: {
      file: title,
      url: await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file),
      ...(thread ? { comment: thread.root.id, opening: thread.root.body.slice(0, 80), ...placeOn(thread.root, textOf(file)) } : {}),
    },
    eventId: result.eventId,
    ...(mentioned.length ? { mentioned } : {}),
    ...(files.length ? { attached: files.map((file) => ({ filename: file.filename, url: file.url, x: file.x })) } : {}),
  }
}

/**
 * A command's file: its address, or an app link to it (ANA-2), read as `links` reads one — the host
 * and type against the published manifests' `urls` (§7.7), so no app's route is known here.
 */
export async function fileArg(context: AgentContext, args: { positional: string[] }, command: string): Promise<string> {
  const link = args.positional[0]
  return isLink(link) ? fileOfLink(context, link.trim()) : addressArg(args, command)
}

/**
 * The SPEC §6.12 change a manifest built, checked tag by tag: this file's `a`, the `field`, the value
 * asked for, the file's own Folder as `h`, an optional `ts`, and `extra` (a content format). A manifest
 * is found by the newest claim on the kind until the workspace's list of apps exists, so any member can
 * publish one; pinning the tags means such a manifest can make this refuse, never make the agent sign
 * something else. `stage` is what a chosen option means (§6.2): the one `stage` tag the change then carries.
 */
export function changeShape(address: string, field: string, meant: string, extra: Record<string, string> = {}, stage?: string) {
  /** `written` is the value the change was built with: the words meant, or a text's merge onto a newer save (§13.3). */
  return (tags: string[][], folder: string, written?: string, namedType?: string): string | undefined => {
    const value = written ?? meant
    // `O` is the file's id beside its address (SPEC §6.2), which interop writes on every change.
    // `K` is the type of the file it changes (§6.2), which interop writes after `O` on a change to a file.
    const type = changeTypeOf(address, namedType)
    const expected: Record<string, string> = { a: address, O: address.split(':').slice(2).join(':'), ...(type ? { K: type } : {}), field, value, h: folder, ...extra }
    const names = tags.map((tag) => tag[0])
    for (const [name, wanted] of Object.entries(expected)) {
      const found = tags.filter((tag) => tag[0] === name)
      if (found.length !== 1 || found[0][1] !== wanted) return `with ${name} not "${wanted.slice(0, 60)}"`
    }
    // A block document names each file it places in `imeta`, as the relay requires (§13.3) — those, and no others.
    const files = JSON.stringify(attachmentsInDocument(value, extra[CONTENT_FORMAT_TAG]).map(imetaTag))
    if (JSON.stringify(tags.filter((tag) => tag[0] === 'imeta')) !== files) return `with imeta tags that are not the files its text places`
    const stages = JSON.stringify(tags.filter((tag) => tag[0] === 'stage'))
    if (stages !== JSON.stringify(stage ? [['stage', field, stage]] : [])) return `with a stage that is not the one its value means`
    const stray = names.find((name) => !(name in expected) && name !== 'ts' && name !== 'imeta' && name !== 'stage')
    return stray ? `with a "${stray}" tag a ${field} change does not carry` : undefined
  }
}

/** The content-format tag a text change carries when it is not marker text (§13.4). */
const formatTag = (format: string | undefined): Record<string, string> => (format ? { [CONTENT_FORMAT_TAG]: format } : {})

/** A file as any app reads it, or a refusal naming the address. */
async function readFile(context: AgentContext, address: string, cache?: ProjectionCache): Promise<ForeignObject> {
  const file = await resolveForeignObject(addrToNaddr(address), relayQuery(context), async () => ({}), undefined, cache)
  // The relay answers an unreadable file and a missing one the same way.
  if (!file) throw new BadRequest(`Nothing readable at ${address}: no such file, or one in a team this key cannot read.`)
  return file
}

/** The file's text as it stands — the folded `description` (§6.10) — and its content model. */
function textOf(file: ForeignObject): { value: string; format: ContentFormat | undefined } {
  const body = file.slots.body
  return { value: body?.value ?? '', format: body?.format }
}

/**
 * What the agent read, as a short fingerprint: `describe` takes it back and refuses when the text
 * changed since, so a person's edit saved in between is never overwritten unseen.
 */
const versionOf = (text: { value: string; format: ContentFormat | undefined }) =>
  createHash('sha256').update(`${text.format ?? ''}\n${text.value}`).digest('hex').slice(0, 12)

/** A `--version` naming a save of the text by its id, as `show` prints it since ALL-6; the 12-character fingerprint is the older one. */
const SAVE_ID = /^[0-9a-f]{64}$/

const handleOf = (address: string) => {
  const pointer = pointerOf(address)
  return { kind: pointer.kind, pubkey: pointer.pubkey, d: pointer.identifier }
}

/**
 * The save the file's text stands at — its current text change, or its first
 * record when the text never changed (§6.1, §6.2): what `show` prints as its
 * `version`, and the change `describe` names as the one it follows: one open of
 * the file (§6.13). Undefined when nothing is readable there.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/every-file-type-is-kept-in-order-and-a-delete-only-marks-the-file.md
 */
async function textHead(context: AgentContext, address: string): Promise<string | undefined> {
  const query = relayQuery(context)
  const handle = handleOf(address)
  const opened = await openFile(query, handle, { text: true })
  return opened && (opened.fields[TEXT_FIELD]?.id ?? opened.root.id)
}

/**
 * The text a `--version` names, checked to be one of this file's saves: a
 * change of its text in its own line (its first `a` the file, its `h` the
 * file's team), or its first record, whose text is the seed. Anything else is
 * refused before it could become a merge's base.
 */
async function textAtVersion(context: AgentContext, address: string, title: string, version: string) {
  const [event] = await relayQuery(context)([{ ids: [version] }])
  const handle = handleOf(address)
  const first = (name: string) => event?.tags.find((tag) => tag[0] === name)?.[1]
  // The first record as it stands, never an older copy of it the relay still answers by id.
  const [root] = event?.kind === handle.kind ? await relayQuery(context)([{ kinds: [handle.kind], authors: [handle.pubkey], '#d': [handle.d], limit: 1 }]) : []
  const isRoot = !!root && event?.id === root.id
  const inLine =
    event?.kind === KIND_CHANGE &&
    first('a') === address &&
    (first('O') === undefined || first('O') === handle.d) &&
    first('h') === (await folderOfFile(context, address)) &&
    fieldsSetBy(event).some((set) => set.field === TEXT_FIELD)
  const text = event?.id === version && (isRoot || inLine) ? (isRoot ? (textOfEvent(event) ?? { value: '' }) : textOfEvent(event)) : undefined
  if (!text) throw new BadRequest(`--version ${version} is not a saved version of the text of ${title}. Pass the \`version\` \`file show\` printed for it. Nothing was published.`)
  return { value: text.value, format: (text.format === BLOCK_DOCUMENT_FORMAT ? 'blocks' : 'marker') as ContentFormat }
}

/** A block as one line of words, for saying where a comment is. */
function blockLine(block: Block): string {
  const words = inlineTextOf(block).replace(/\s+/g, ' ').trim()
  const line = words || `[${block.type}]`
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

/**
 * Where on the file a thread is, against the text as it is now (§13.6's states): the blocks it is on,
 * the words it quotes, or that the blocks are gone. `resolveCommentAnchor` keeps "about the whole file"
 * and "its blocks were deleted" apart, which a reader must never merge.
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-comment-points-at-blocks-and-the-words-quoted.md
 */
function placeOn(event: { kind: number; tags: string[][] }, text: { value: string; format: ContentFormat | undefined }) {
  const anchor = resolveCommentAnchor(event, text.value, text.format ?? 'marker')
  const quote = event.tags.find((tag) => tag[0] === 'quote')?.[1]
  switch (anchor.state) {
    case 'unanchored':
      return { on: 'the whole file' }
    case 'resolved':
      return { on: 'blocks', blocks: anchor.blocks.map((block) => ({ id: block.id, text: blockLine(block) })), ...(quote ? { quote } : {}) }
    case 'reworded':
      return { on: 'blocks, reworded since', blocks: anchor.blocks.map((block) => ({ id: block.id, text: blockLine(block) })), quoted: anchor.quote.start }
    case 'detached':
      return { on: 'blocks no longer in the text', blocks: anchor.ids.map((id) => ({ id })) }
    case 'unaddressable':
      return { on: 'blocks of a text with none', blocks: anchor.ids.map((id) => ({ id })) }
  }
}

/** The threads whose blocks this new text removes: on blocks now, detached after. */
function detachedBy(conversations: Conversation[], before: { value: string; format: ContentFormat | undefined }, after: string) {
  const now = { value: after, format: 'blocks' as ContentFormat }
  return conversations.filter((thread) => {
    const was = resolveCommentAnchor(thread.root, before.value, before.format ?? 'marker').state
    return (was === 'resolved' || was === 'reworded') && resolveCommentAnchor(thread.root, now.value, now.format).state === 'detached'
  })
}

/** A Folder by name or id, among every Folder record this key can read — archived and nested ones included, so a shared name is refused as ambiguous. */
function findFolder(folders: FolderRecord[], reference: string): FolderRecord {
  return resolveOne(folders, reference, {
    noun: 'team',
    exact: (folder) => [folder.id, folder.name ?? ''],
    text: (folder) => folder.name ?? '',
    label: (folder) => `${folder.name ?? 'unnamed'} (${folder.id.slice(0, 8)}…)`,
    hint: 'Pass a team name or id.',
  })
}

/**
 * The app action that starts a file of this type in a Folder: a creation the Folder offers, as Leaf's
 * and Peek's "New" menus read it — interop resolves the Folder and sweeps the manifests declaring a
 * creation on it, with whatever filter on their signer it applies, and `resolveActingManifest` hands
 * back only a manifest that sweep found. The type is the noun that manifest's projection gives the
 * emitted kind (§7.2), so a new app's type is creatable with nothing added here.
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/claude-learns-each-app-from-its-manifest.md
 */
async function creatorOf(context: AgentContext, channel: string, type: string, cache: ProjectionCache) {
  const query = relayQuery(context)
  const pointer = pointerOf(channel)
  const folder = await resolveForeignObject(addrToNaddr(channel), query, async () => ({}), undefined, cache)
  const nouns = new Set<string>()
  const found = new Map<number, { actionId: string; manifest: Manifest }>()
  for (const offered of folder?.actions ?? []) {
    if (offered.control !== 'form' || !offered.declaredBy) continue
    const acting = await resolveActingManifest(pointer, offered.declaredBy.address, query, cache)
    const action = acting?.manifest.actions?.find((candidate) => candidate.id === offered.id)
    const kind = action?.emits?.kind
    if (!acting || kind === undefined || !action?.emits?.listed) continue
    const noun = (acting.manifest.projections as Record<string, { noun?: string }> | undefined)?.[kind]?.noun
    if (!noun) continue
    nouns.add(noun)
    if (noun.toLowerCase() === type.toLowerCase() && !found.has(kind)) found.set(kind, { actionId: offered.id, manifest: acting.manifest })
  }
  if (found.size === 0) {
    throw new BadRequest(`No app offers a way to start a "${type}" in this team. The types that can be: ${[...nouns].sort().join(', ') || 'none'}. Nothing was published.`)
  }
  if (found.size > 1) throw new BadRequest(`More than one kind of file is called "${type}" (${[...found.keys()].join(', ')}), so which one is meant is unclear. Nothing was published.`)
  const [[kind, creator]] = [...found]
  return { kind, ...creator }
}

/** A file's conversation, printed as Leaf's comments column draws it: by thread, each with its place. */
async function printedComments(context: AgentContext, address: string, cache: ProjectionCache, text: ReturnType<typeof textOf>) {
  const { conversations, edits, resolved } = await readConversation(context, { address }, cache)
  const directory = await profilesOf(
    relayQuery(context),
    conversations.flatMap((thread) => [thread.root, ...thread.replies].map((message) => message.author)),
  )
  const who = (pubkey: string) => directory.get(pubkey)?.name ?? `${pubkey.slice(0, 8)}…`
  return conversations.map((thread) => ({
    // What `comment --reply` takes.
    id: thread.root.id,
    ...placeOn(thread.root, text),
    resolved: resolved.has(thread.root.id) || undefined,
    messages: [thread.root, ...thread.replies].map((message) => ({
      id: message.id,
      by: who(message.author),
      at: new Date(message.createdAt * 1000).toISOString(),
      ...edited(edits, message),
    })),
  }))
}

/** A file's status and its other values, as its app names them: a customer's stage, its owner (ANE-3). */
async function shownValues(context: AgentContext, file: ForeignObject) {
  const status = file.slots.status?.value
  const held = file.meta.filter((slot) => slot.value)
  const people = await profilesOf(relayQuery(context), held.filter((slot) => slot.isPubkey).map((slot) => slot.value))
  const properties = held.map((slot) => ({
    // An app may leave a slot unnamed: its field says what it is.
    label: slot.label ?? slot.field,
    value: slot.isPubkey ? (people.get(slot.value)?.name ?? `${slot.value.slice(0, 8)}…`) : slot.value,
  }))
  return { ...(status ? { status } : {}), ...(properties.length ? { properties } : {}) }
}

export const fileApp: AgentApp = {
  name: 'file',
  summary: 'any file by its address, through its own app’s manifest',
  commands: [
    {
      name: 'create',
      // The file's own kind is the manifest's, so it is checked once the action is built.
      signs: [KIND.FOLDER_COMMAND],
      summary: 'start a file of any app’s type in a team — a Leaf document included',
      usage: 'create --folder <name|id> --type <noun> --title "..." [--summary "..."] [--description "..."] [--mention <key|npub|handle>[,…]]',
      async run(context, args) {
        const folderRef = flagValue(args, 'folder')
        if (!folderRef) throw new BadRequest('create needs --folder: the team the file goes in.')
        const type = flagValue(args, 'type')
        if (!type) throw new BadRequest('create needs --type, what the file\'s app calls it: "document" for a Leaf page.')
        const title = flagValue(args, 'title')
        if (!title) throw new BadRequest('create needs --title.')
        const summary = summaryText(flagValue(args, 'summary') ?? '')
        const description = flagValue(args, 'description')
        if (flagValue(args, 'mention') !== undefined && description === undefined) {
          throw new BadRequest('--mention goes with --description: it names the people the new text mentions. Nothing was published.')
        }
        const asked = await askedToMentionInText(context, flagValue(args, 'mention'))

        const query = relayQuery(context)
        // The Folders' own records: `listFolders` also reads every listed file's change history, ~100 s on production (e0e3e907).
        const folder = findFolder(await listFolderRecords(query), folderRef)
        // A group with no relay-signed state is a conversation space; an `add` there would publish state listing nothing (peek#192).
        if (!folder.hasState) throw new BadRequest(`${folder.name ?? folder.id} is not a team that lists files, so nothing can be started in it. Nothing was published.`)

        const channel = folder.channel ?? `${KIND_CHANNEL_METADATA}::${folder.id}`
        const { kind, actionId, manifest: creator } = await creatorOf(context, channel, type, createProjectionCache())
        const id = randomUUID()
        const address = `${kind}:${context.signer.pubkey}:${id}`
        // The manifest that will fold the new file — the one its address resolves to, as `ship create-project` acts with.
        const resolved = await resolveManifest(pointerOf(address), query)
        if (!resolved?.manifest.actions?.some((action) => action.id === actionId)) {
          throw new BadRequest(`The app that owns a ${type} declares no "${actionId}" for this key's files. Nothing was published.`)
        }
        const route = summary ? summaryRoute(resolved.manifest, actionId, kind) : undefined
        if (summary && !route) throw new BadRequest(`A ${type} takes no summary yet, so --summary has nowhere to go. Nothing was published.`)
        if (description && !describeAction(resolved.manifest, { kind })) throw new BadRequest(`A ${type} takes no text, so --description has nowhere to go. Nothing was published.`)
        const body = description ? await describePlacing(context, '', undefined, description) : undefined
        // A mention in the new text adds the person beside it (§11.8); built now, so a refusal publishes nothing.
        const adds = body ? await planMentionAdds(context, { file: address, folder: folder.id, saved: fileText(body.value, body.contentFormat), editedFrom: null, asked }) : NO_MENTIONS

        const built = buildActionEvents({
          manifest: creator,
          kind: KIND_CHANNEL_METADATA,
          address: channel,
          objectAuthor: pointerOf(channel).pubkey,
          folder: folder.id,
          actionId,
          value: { title, ...(route === 'seed' ? { summary } : {}) },
          newId: id,
          folderHasState: folder.hasState,
          pubkey: context.signer.pubkey,
          createdAtMs: Date.now(),
        })
        if (typeof built === 'string') throw new BadRequest(built)
        if (built[0]?.kind !== kind) throw new BadRequest(`Starting a ${type} here would not write one. Nothing was published.`)
        const stray = built.find((event, i) => i > 0 && event.kind !== KIND.FOLDER_COMMAND)
        if (stray) throw new BadRequest(`Starting a ${type} here would write a kind:${stray.kind}, which create does not write. Nothing was published.`)
        const unsignable = refuseUnsignable(
          { name: 'create', summary: '', run: async () => undefined, signs: [kind, ...(body || route === 'change' ? [KIND_CHANGE] : [])] },
          context.allowedKinds,
        )
        if (unsignable) throw new BadRequest(`${unsignable} Nothing was published.`)

        // The file first, so a refused listing leaves a file reachable by its address rather than a listing pointing at nothing.
        const [unsignedFile, ...placement] = built
        const signed = await context.signer.sign(unsignedFile)
        published(await context.relay.publish(signed), `a new ${type} "${title}"`)
        for (const unsigned of placement) {
          const result = await context.relay.publish(await context.signer.sign(unsigned))
          if (!result.ok) {
            throw new BadRequest(`Created "${title}" (${address}) but ${folder.name ?? folder.id} refused to list it: ${result.reason ?? 'no reason given'}`)
          }
        }
        const named = { address, title }
        // A new file's first changes each follow its first record (§6.1, §6.2), as a relay keeping its type in order requires.
        const first = { prev: signed.id }
        if (route === 'change') {
          published(
            await actOnFile(context, named, summaryAction, summary, KIND_CHANGE, undefined, changeShape(address, 'summary', summary), undefined, [], undefined, 'summary', first),
            `the summary of "${title}" — the file itself was created, ${address}, without one`,
          )
        }
        if (body) {
          const result = await actOnFile(
            context,
            named,
            describeAction,
            body.value,
            KIND_CHANGE,
            undefined,
            changeShape(address, 'description', body.value, formatTag(body.contentFormat)),
            body.contentFormat,
            [],
            undefined,
            TEXT_FIELD,
            first,
          )
          published(result, `the text of "${title}" — the file itself was created, ${address}, without it`)
        }
        const mentioned = await publishMentionAdds(context, adds, `The text of "${title}" (${address})`)

        const file = await resolveForeignObject(addrToNaddr(address), query, async () => ({}))
        return {
          created: { title, type, address, folder: folder.name ?? folder.id, ...(summary ? { summary } : {}), url: await fileLinkOf(context, address, title, file?.openUrl, file ?? undefined) },
          eventId: signed.id,
          ...(body?.blocks ? { blocks: body.blocks.added } : {}),
          ...mentioned,
          ...(summaryWarning(summary) ? { note: summaryWarning(summary) } : {}),
        }
      },
    },
    {
      name: 'show',
      summary: 'one file by its address: its text, one chunk per block, and its comments with the block each is on',
      usage: 'show <kind:pubkey:d | app link>',
      async run(context, args) {
        const address = await fileArg(context, args, 'show')
        const cache = createProjectionCache()
        const [file, folderId, head, initiatives] = await Promise.all([
          readFile(context, address, cache),
          folderOfFile(context, address),
          textHead(context, address),
          // A topic's list names any file by its id (SPEC §6.14), so a page or a topic is in initiatives as a project is.
          printedInitiatives(context, pointerOf(address).identifier, cache),
        ])
        const text = textOf(file)
        // The Folder's own record names it (§3.2); `listFolders` would read every Folder's listing for one name.
        const [channel] = folderId ? await relayQuery(context)([{ kinds: [KIND_FOLDER], '#d': [folderId], limit: 1 }]) : []
        const folder = channel ? { name: channel.tags.find((tag) => tag[0] === 'name')?.[1] } : undefined
        return {
          title: file.slots.title?.value ?? address,
          // A file no app the workspace added opens (fb6e45f8): what it is, and that nothing here opens or changes it.
          ...(file.unclaimed ? { type: file.noun, note: 'No app here opens this file. It can be read and commented on, not changed.' } : {}),
          summary: file.slots.subtitle?.value,
          ...(await shownValues(context, file)),
          folder: folder?.name ?? folderId,
          // `file create --folder` takes it, where two Folders can share a name.
          folderId,
          address,
          url: await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file),
          // The initiatives whose list names it (CLA-1), or "none".
          initiatives,
          /*
            The text as `describe` takes it back: one chunk per block, a blank
            line apart. `version` is the save that text is (§6.2); pass it to
            `describe`, so a change saved in between is merged with yours, never
            overwritten.
          */
          format: formatName(text.format),
          version: head ?? versionOf(text),
          text: descriptionText(text.value, text.format),
          // How each link in it draws — chip, row, card or a link on words — which the text cannot say (WBD-9).
          links: await printedLinks(context, text.value, text.format),
          comments: await printedComments(context, address, cache, text),
        }
      },
    },
    actCommand,
    blocksCommand,
    markCommand,
    saveArtifactCommand,
    readArtifactCommand,
    {
      name: 'describe',
      signs: [KIND_CHANGE],
      summary: 'change a file’s text by its address, keeping every block the new text leaves unchanged',
      usage: 'describe <kind:pubkey:d | app link> --version <from show> --description "..." [--mention <key|npub|handle>[,…]]',
      async run(context, args) {
        const address = await fileArg(context, args, 'describe')
        const version = flagValue(args, 'version')
        if (!version) throw new BadRequest('describe needs --version, as `file show` printed it, so a change saved since you read the text is not overwritten.')
        const text = flagValue(args, 'description')
        if (text === undefined) throw new BadRequest('describe needs --description: the whole text, as `file show` printed it, with your change.')
        const asked = await askedToMentionInText(context, flagValue(args, 'mention'))

        // Read again now, just before writing: the version is checked against the text as it stands.
        const cache = createProjectionCache()
        const file = await readFile(context, address, cache)
        const title = file.slots.title?.value ?? address
        /*
          The change follows the save the version names (§6.2). One naming an
          older save is refused by the relay as stale, and `writeChange` merges
          it onto what was saved since, keeping their words (§13.3), or stops
          with who saved it when both changed one block. The older fingerprint
          version only refuses a changed text.
        */
        const head = await textHead(context, address)
        if (!head) throw new BadRequest(`The text of ${title} could not be read again just now. Nothing was published.`)
        let before = textOf(file)
        // The save it was made on: an older one is refused as stale by the relay and merged onto the text as it is now.
        let prev = head
        if (SAVE_ID.test(version)) {
          if (version !== head) {
            before = await textAtVersion(context, address, title, version)
            prev = version
          }
        } else if (versionOf(before) !== version) {
          throw new BadRequest(
            `The text of ${title} changed since you read it (version ${version}, now ${head}): somebody saved an edit in between. ` +
              'Read it again with `file show` and make your change on what it says now. Nothing was published.',
          )
        }
        const next = await describePlacing(context, before.value, before.format, text)
        // A mention in the new text adds the person beside the save (§11.8); built first, so a refusal publishes nothing.
        const folder = await folderOfFile(context, address)
        if (!folder) throw new BadRequest(`${title} has no team on the relay, so there is nowhere to write. Nothing was published.`)
        const adds = await planMentionAdds(context, { file: address, folder, saved: fileText(next.value, next.contentFormat), editedFrom: fileText(before.value, before.format), asked })
        const result = await actOnFile(
          context,
          { address, title },
          describeAction,
          next.value,
          KIND_CHANGE,
          undefined,
          changeShape(address, 'description', next.value, formatTag(next.contentFormat)),
          next.contentFormat,
          [],
          undefined,
          TEXT_FIELD,
          { prev },
        )
        if (!result.ok && result.written && 'asks' in result.written) throw await textAsks(context, title, result.written.asks, result.written.theirs, [], 'file')
        published(result, `the text of ${title}`)
        const merged = result.written ? await mergedLine(context, result.written) : undefined
        const mentioned = await publishMentionAdds(context, adds, `The text of ${title}`)

        // Which comments now sit on blocks that are gone, so whoever wrote them can be told (§13.6).
        const detached = next.blocks?.removed.length
          ? detachedBy((await readConversation(context, { address }, cache)).conversations, before, next.value)
          : []
        return {
          // The save this one made is the version the next `describe` takes.
          changed: { file: title, address, url: await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file), version: result.eventId },
          ...(next.blocks ? { blocks: next.blocks } : {}),
          eventId: result.eventId,
          ...(merged ? { merged } : {}),
          ...mentioned,
          ...(detached.length
            ? {
                detached: detached.map((thread) => ({ id: thread.root.id, opening: thread.root.body.slice(0, 80) })),
                note: `${detached.length} comment(s) were on blocks this text removed; they now show as detached.`,
              }
            : {}),
        }
      },
    },
    {
      name: 'comment',
      signs: [KIND.COMMENT],
      summary: 'comment on any file by its address, or reply in one of its threads, in that thread’s place',
      usage: 'comment <kind:pubkey:d | app link> --body "..." [--reply <comment id|phrase>] [--mention <key|npub|handle>[,…]] [--attach <path>[,…]]',
      async run(context, args) {
        return commentOnFile(context, await fileArg(context, args, 'comment'), args)
      },
    },
    {
      name: 'summarize',
      signs: [KIND_CHANGE],
      summary: "change any file's summary — a Leaf page's included — by its address",
      usage: 'summarize <kind:pubkey:d | app link> --summary "..."',
      async run(context, args) {
        const address = await fileArg(context, args, 'summarize')
        const text = flagValue(args, 'summary')
        if (text === undefined) throw new BadRequest('summarize needs --summary. An empty one clears it.')
        const summary = summaryText(text)

        // Read as any app reads it, so the answer names the file and what its summary was. A file this key
        // cannot read is refused by `actOnFile`, which reads the root before building anything.
        const file = await resolveForeignObject(addrToNaddr(address), relayQuery(context), async () => ({}))
        const title = file?.slots.title?.value ?? address

        // After the summary's current change (§6.2): a summary set again keeps the later, as people's do.
        const result = await actOnFile(context, { address, title }, summaryAction, summary, KIND_CHANGE, undefined, changeShape(address, 'summary', summary), undefined, [], undefined, 'summary')
        published(result, `the summary of ${title}`)

        return {
          changed: { file: title, address, from: file?.slots.subtitle?.value ?? '', to: summary },
          eventId: result.eventId,
          ...(summaryWarning(summary) ? { note: summaryWarning(summary) } : {}),
        }
      },
    },
    {
      /*
        Any file, archived the way its own app's Archive does it (AGE-21): the
        manifest's action setting `archived`, `true` or empty, in the file's own
        Folder, the resolution as the change's content (FOL-46) — Leaf's
        `archiveDocument` and Peek's topic menu write the same event. Nothing
        is written to what is beneath it; every reader hides that with it.
      */
      name: 'archive',
      signs: [KIND_CHANGE],
      summary: 'archive any file by its address — a Leaf page or a Peek topic included — with a resolution, or bring it back',
      usage: 'archive <kind:pubkey:d | app link> [--resolution <text>] [--unarchive]',
      async run(context, args) {
        const address = await fileArg(context, args, 'archive')
        const archived = !args.flags.unarchive
        const resolution = args.flags.resolution
        if (resolution === true) throw new BadRequest('--resolution takes the text to show, in quotes.')
        if (!archived && resolution !== undefined) throw new BadRequest('--resolution goes with an archive; bringing a file back takes none.')

        // A team's archive counts only from its owners and admins (SPEC §3.2), which `ship archive` checks; this does not.
        if (pointerOf(address).kind === KIND_FOLDER) {
          throw new BadRequest('A team is archived with `ship archive`, which checks that this identity is one of its owners or admins. Nothing was published.')
        }

        const cache = createProjectionCache()
        const file = await readFile(context, address, cache)
        const title = file.slots.title?.value ?? address
        // The file's own archive; one inherited from a file above it is read only when it is needed, to say so.
        const own = Boolean(file.archived)
        const unchanged = { file: title, address }

        // Said rather than silently done, as `ship archive` says it: the listings hide the result.
        if (archived && own) return { unchanged, note: 'That file is already archived. Pass --unarchive to bring it back.' }
        if (!archived && !own) {
          const above = (await archiveOfFile(context, address, cache))?.with
          return {
            unchanged,
            note: above
              ? `That file is not archived itself; it is hidden with ${await nameOf(context, above, cache)}, and is listed again only when that is unarchived. Nothing was published.`
              : 'That file is not archived, so there is nothing to bring back.',
          }
        }

        const value = archived ? 'true' : ''
        const note = archived && typeof resolution === 'string' ? resolution : undefined
        const result = await actOnFile(context, { address, title }, archiveAction, value, KIND_CHANGE, undefined, changeShape(address, 'archived', value), undefined, [], note, 'archived')
        published(result, `${archived ? 'archiving' : 'unarchiving'} ${title}`)

        return {
          changed: { file: title, address, url: await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file) },
          archived,
          ...(note ? { resolution: note } : {}),
          eventId: result.eventId,
          note: archived
            ? "Hidden from its app's lists, with what sits under it. A link still opens it, with the resolution first. Reverse with --unarchive; nothing is deleted."
            : 'Back in the lists, with what was hidden with it — unless a file above it is archived too, which hides it until that is unarchived.',
        }
      },
    },
    {
      name: 'resolve',
      signs: [KIND.ASSERTION],
      summary: 'resolve a comment thread on any file by its address, or reopen one, as Resolve and Reopen do in every app',
      usage: 'resolve <kind:pubkey:d | app link> --thread <comment id|phrase> --note "..." [--reopen]',
      async run(context, args) {
        const address = await fileArg(context, args, 'resolve')
        const threadRef = flagValue(args, 'thread')
        if (!threadRef) throw new BadRequest("resolve needs --thread: a thread's opening comment id, as `file show` prints it, or a phrase from it.")
        const action = args.flags.reopen ? 'reopened' : 'resolved'
        // What an agent does says why, shown beside it in every app.
        // why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-agents-change-says-why-in-its-note.md
        const note = typeof args.flags.note === 'string' ? args.flags.note.trim() : ''
        if (!note) throw new BadRequest(`resolve needs --note: why the thread is ${action}, in words a person can check, such as "Miky agreed this in the session". Nothing was published.`)

        const cache = createProjectionCache()
        const file = await readFile(context, address, cache)
        const title = file.slots.title?.value ?? address
        // An archived file's threads offer neither Resolve nor Reopen (SPEC §6.4, §6.5).
        const archive = await archiveOfFile(context, address, cache)
        if (archive) {
          const above = archive.with ? `, with ${await nameOf(context, archive.with, cache)},` : ''
          throw new BadRequest(`${title} is archived${above} so its threads can be neither resolved nor reopened. Nothing was published.`)
        }
        const { conversations, edits, states } = await readConversation(context, { address }, cache)
        if (!conversations.length) throw new BadRequest(`${title} has no comment threads. Nothing was published.`)

        // Only a thread's top-level message has a state: a reply's id names the thread it is in, so it is refused, never walked up (§6.4).
        const ref = threadRef.toLowerCase()
        const isIdPrefix = /^[0-9a-f]{8,64}$/.test(ref)
        const reply = isIdPrefix ? conversations.find((thread) => thread.replies.some((message) => message.id.startsWith(ref))) : undefined
        if (reply) {
          throw new BadRequest(`That id is a reply in the thread ${reply.root.id} ("${edited(edits, reply.root).body.slice(0, 60)}"). Pass that thread's id. Nothing was published.`)
        }
        const thread = findThread(
          conversations.map((conversation) => ({ id: conversation.root.id, opening: edited(edits, conversation.root).body, conversation })),
          threadRef,
        ).conversation
        if (!thread.root.folder) throw new BadRequest('That thread names no team, so a resolution of it has nowhere to be published. Nothing was published.')

        const opening = edited(edits, thread.root).body.slice(0, 80)
        const fileUrl = await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file)
        const place = placeOn(thread.root, textOf(file))
        const current = states[thread.root.id]
        const isResolved = current?.action === 'resolved'
        // Said rather than written again, as `archive` says it: a second resolve would only restamp who did it.
        if (isResolved === (action === 'resolved')) {
          const by = current ? (await profilesOf(relayQuery(context), [current.by])).get(current.by)?.name ?? `${current.by.slice(0, 8)}…` : undefined
          const when = current ? `${new Date(current.at * 1000).toUTCString().slice(5, 22)} UTC` : ''
          return {
            unchanged: { file: title, url: fileUrl, thread: thread.root.id, opening, ...place },
            note: isResolved
              ? `That thread is already resolved, by ${by} on ${when}. Reopening it is a separate request. Nothing was published.`
              : 'That thread is open, so there is nothing to reopen. Nothing was published.',
          }
        }

        // The newest counts (§6.3): one dated after now, by a clock running ahead, would still win over this one.
        const now = Date.now()
        if (current && current.orderMs >= now) {
          throw new BadRequest(`That thread's last ${current.action === 'resolved' ? 'resolve' : 'reopen'} is dated after now, so a new one would not count yet. Try again in a minute. Nothing was published.`)
        }
        if (Buffer.byteLength(note) > MAX_RATIONALE_BYTES) {
          throw new BadRequest(`--note is longer than a resolution carries (${MAX_RATIONALE_BYTES} bytes). Nothing was published.`)
        }

        const event = buildResolution(context.signer.pubkey, now, {
          channelUuid: thread.root.folder,
          targetEventId: thread.root.id,
          action,
          rationale: note,
        })
        const signed = await context.signer.sign(event)
        const result = await context.relay.publish(signed)
        published(result, `${action === 'resolved' ? 'resolving' : 'reopening'} a thread on ${title}`)
        return {
          [action]: { file: title, url: fileUrl, thread: thread.root.id, opening, ...place },
          note,
          eventId: result.eventId ?? signed.id,
        }
      },
    },
    initiativesCommand,
    addToInitiativeCommand,
  ],
}
