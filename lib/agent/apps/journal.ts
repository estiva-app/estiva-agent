/**
 * `ship journal`: record a Decision or an Update on a project's Journal (THE-29), or a To-do about a
 * project or an issue (ATO-5), which `convert` turns into an issue.
 *
 * An entry is a highlight (`osnova.highlight`, TYPES.md): a `kind:30852` file filed
 * in the team of the issue or project it is about, read by that team. It is written
 * in three events, each signed by this agent's own key:
 *
 *   1. the first record: its title and word, nothing else (SPEC §6.1);
 *   2. its text, a block document, when one is given;
 *   3. one change setting `about` (+`o`), `decider` (+`p`) and `status` (+`stage`) together,
 *      so an entry never stands half-written ("Decided by Miky · Proposed").
 *
 * Every change carries why as its note (SPEC §6.2): where the decision was said.
 * A decision a person gave lands accepted, their answer being the approval; a call
 * the agent made itself names the agent as its decider and stays Proposed; an
 * Update lands accepted (Miky, 28 Nov).
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-highlight-is-one-type-and-its-word-is-a-field.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-agents-change-says-why-in-its-note.md
 */
import { randomUUID } from 'node:crypto'
import { byOrder, KIND_CHANGE } from '@estiva-app/conversation'
import { addrToNaddr, type SignedEvent } from '@estiva-app/protocol'
import {
  buildSuggestion,
  folderOf,
  KIND_SUGGESTION,
  listEntries,
  listFiles,
  listFolderRecords,
  suggestionRefusal,
  topicList,
  todoAnswer,
  writeChange,
  writeChanges,
  type FolderRecord,
  type QueryFn,
  type TodoPlace,
} from '@estiva-app/interop'
import { loadQuery, relayQuery } from '../act-on-file'
import { describePlacing } from '../attachments'
import { BadRequest, flagValue, type AgentCommand, type AgentContext } from '../cli'
import { mayPublish } from '../credentials'
import { fileLinkOf } from '../links'
import { askedToMention } from '../mentions'
import { profilesOf } from '../profiles'
import { findMilestone } from './milestones'
import { findIssue, findProject, referenceOf } from './ship'
import { headsOf, placeLabel, suggestionsAbout, type ProjectNamed, type SuggestionLine } from './suggestions'
import { KIND, loadWorkspace } from './ship-workspace'

export const KIND_HIGHLIGHT = 30852
const KIND_COMMENT = 1111
const TYPE = 'osnova.highlight'
/**
 * The words the agent records and reads. A To-do (ATO-5) is a light task parked about a project or an issue,
 * turned into an issue by `convert` when a person says so; it reads Proposed until then (TYPES, "A To-do is a
 * word of a highlight").
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-to-do-is-a-word-of-a-highlight-and-becomes-an-issue-by-converting.md
 */
const WORDS = ['decision', 'update', 'todo'] as const
type Word = (typeof WORDS)[number]
const WORD_LABELS: Record<Word, string> = { decision: 'Decision', update: 'Update', todo: 'To-do' }
/** Where a To-do would go, as `--suggest` takes it: the places Ship's Scope to decide offers. */
const SUGGEST_WORDS = ['issue', 'new-project', 'later', 'not'] as const
type SuggestWord = (typeof SUGGEST_WORDS)[number]

/** Who can read a team: its members when it is private, else everyone in the company (SPEC §3.1, §3.3). */
export type Readers = { everyone: true } | { everyone: false; members: Set<string> }

/** The people `target` lets read who `source` does not; `everyone` when the target is open and the source is not. */
export function widerReaders(target: Readers, source: Readers): { everyone: true } | { everyone: false; extra: string[] } | undefined {
  if (target.everyone) return source.everyone ? undefined : { everyone: true }
  if (source.everyone) return undefined
  const extra = [...target.members].filter((key) => !source.members.has(key))
  return extra.length ? { everyone: false, extra } : undefined
}

/**
 * A team's readers, from its record and the relay's member list (`kind:39002`, NIP-29) when it is private.
 * Only a list signed by the key that signed the team's own record counts (the relay); a private team whose
 * list cannot be read is refused as unknown, never read as having no readers.
 */
async function readersOf(query: QueryFn, folder: FolderRecord): Promise<Readers> {
  if (!folder.private) return { everyone: true }
  const events = await query([{ kinds: [39000, 39002], '#d': [folder.id] }] as never)
  const newest = (kind: number, author?: string) =>
    events.filter((e) => e.kind === kind && (author === undefined || e.pubkey === author)).sort((a, b) => b.created_at - a.created_at)[0]
  const record = newest(39000)
  const list = record ? newest(39002, record.pubkey) : undefined
  if (!list) throw new BadRequest(`Who reads ${folder.name ?? folder.id} cannot be read here, so whether the entry would reach more people is unknown. Nothing was recorded.`)
  return { everyone: false, members: new Set(list.tags.filter((t) => t[0] === 'p' && t[1]).map((t) => t[1])) }
}

/** The team a `--from` place names: a team by id or name, or a file by address, whose team is its `h` (a project's `buzz-channel`, §3.1). */
async function teamOfPlace(query: QueryFn, folders: FolderRecord[], place: string): Promise<FolderRecord> {
  const byTeam = folders.find((f) => f.id === place) ?? folders.filter((f) => f.name?.toLowerCase() === place.toLowerCase())
  if (!Array.isArray(byTeam)) return byTeam
  if (byTeam.length === 1) return byTeam[0]
  if (byTeam.length > 1) throw new BadRequest(`More than one team is called "${place}": name it by its id. Nothing was recorded.`)
  const [kind, author, d] = place.split(':')
  if (!d) throw new BadRequest(`--from "${place}" is neither a team nor a file address. Nothing was recorded.`)
  const [root] = await query([{ kinds: [Number(kind)], authors: [author], '#d': [d] }] as never)
  const h = root ? folderOf(root as never) : undefined
  const team = h ? folders.find((f) => f.id === h) : undefined
  if (!team) throw new BadRequest(`--from ${place}: its team cannot be read here, so whether the entry would reach more people is unknown. Nothing was recorded.`)
  return team
}

export const journalCommand: AgentCommand = {
  name: 'journal',
  signs: [KIND_HIGHLIGHT, KIND_CHANGE],
  summary: 'record a Decision, an Update or a To-do on the Journal of the project an issue is in',
  usage:
    'journal --word decision|update|todo --about <issue|project ref or link> --title "..." --why "where it was said" [--text "..."] ' +
    '[--by <key|npub|handle> (the person who decided; else the call is yours and stays Proposed)] ' +
    '[--answer <comment id> (their answer in the issue\'s or project\'s conversation, in place of --by)] [--from <team|file address>[,…]] [--wider-ok] ' +
    '[--suggest issue|new-project|later|not (with --word todo: where you would put it, for a person to accept) ' +
    '--reason "why there" [--place <project ref, with issue, when not the one it is about | the new project\'s title, with new-project>] ' +
    '[--milestone <number|name> (with issue: the milestone of that project it would go into)]]',
  async run(context, args) {
    const word = flagValue(args, 'word') as Word | undefined
    if (!word || !WORDS.includes(word)) throw new BadRequest('journal needs --word decision, update or todo. Nothing was recorded.')
    const title = flagValue(args, 'title')?.trim()
    if (!title) throw new BadRequest('journal needs --title, one line. Nothing was recorded.')
    const answerId = flagValue(args, 'answer')?.trim()
    let why = flagValue(args, 'why')?.trim()
    if (!why && !answerId) {
      throw new BadRequest('journal needs --why: where it was decided or what happened, a comment link or "said in a Claude session, <date>". Nothing was recorded.')
    }
    const aboutRef = flagValue(args, 'about')
    if (!aboutRef) throw new BadRequest('journal needs --about: the issue or project it is about. Nothing was recorded.')
    const byFlag = flagValue(args, 'by')
    if (byFlag !== undefined && word !== 'decision') throw new BadRequest('--by names who decided, so it goes with --word decision. Nothing was recorded.')
    if (answerId !== undefined && word !== 'decision') throw new BadRequest('--answer is a person\'s answer to a question, so it goes with --word decision. Nothing was recorded.')
    // `me` would be the agent elsewhere and its person under `--lead`: here it names nobody, so a call the agent made
    // never lands accepted under its person's name by a slip of that word (Miky, NOA-8 kickoff, 14 Dec 2026).
    if (typeof byFlag === 'string' && byFlag.trim().toLowerCase() === 'me') {
      throw new BadRequest('--by names the person who decided, by their handle or key, never "me". A call you made yourself is recorded without --by and stays Proposed. Nothing was recorded.')
    }
    if (answerId !== undefined && byFlag !== undefined) throw new BadRequest('--answer names who decided by the comment\'s own signer: pass it without --by. Nothing was recorded.')
    const text = flagValue(args, 'text')
    const suggest = flagValue(args, 'suggest')?.trim() as SuggestWord | undefined
    const reason = flagValue(args, 'reason')?.trim()
    const placeFlag = flagValue(args, 'place')?.trim()
    const milestoneFlag = flagValue(args, 'milestone')?.trim()
    if (suggest === undefined && (reason !== undefined || placeFlag !== undefined || milestoneFlag !== undefined)) throw new BadRequest('--reason, --place and --milestone go with --suggest. Nothing was recorded.')
    // A new project has no milestones yet, and Later or Not doing puts it in no project (TYPES.md, ISSU-6).
    if (milestoneFlag !== undefined && suggest !== 'issue') throw new BadRequest(`--milestone goes with --suggest issue: the milestone of the project it would go into. Nothing was recorded.`)
    if (milestoneFlag === '') throw new BadRequest('--milestone needs the milestone: its number or its name. Leave it out for no milestone. Nothing was recorded.')
    if (suggest !== undefined) {
      if (word !== 'todo') throw new BadRequest('--suggest says where a To-do would go, so it goes with --word todo. Nothing was recorded.')
      if (!SUGGEST_WORDS.includes(suggest)) throw new BadRequest('--suggest takes issue, new-project, later or not. Nothing was recorded.')
      if (!reason) throw new BadRequest('--suggest needs --reason: why you would put it there, in a sentence a person reads. Nothing was recorded.')
      if (suggest === 'new-project' && !placeFlag) throw new BadRequest('--suggest new-project needs --place: the new project\'s title. Nothing was recorded.')
      if ((suggest === 'later' || suggest === 'not') && placeFlag !== undefined) throw new BadRequest(`--place goes with --suggest issue or new-project, not ${suggest}. Nothing was recorded.`)
      // Said before the To-do is written, never after it stands without its suggestion.
      if (!mayPublish(context.allowedKinds, KIND_SUGGESTION)) {
        throw new BadRequest(`This credential may not sign kind ${KIND_SUGGESTION}, which a suggestion is. Record the To-do without --suggest, and say where you would put it in --why. Nothing was recorded.`)
      }
    }

    const query = loadQuery(context)
    const workspace = await loadWorkspace(context, query)
    // An issue's or a project's link names it as its address does (ANA-7).
    const about = aboutOf(workspace, await referenceOf(context, aboutRef, [KIND.ISSUE, KIND.PROJECT]))
    const me = context.signer.pubkey
    /*
      Where the To-do would go (TYPES.md, a To-do's answers). A project is named by its full address, the one
      it is about unless --place names another: never "the one it is about now", which a later move would change.
    */
    let place: TodoPlace | undefined
    let placeReads: string | undefined
    if (suggest === 'issue') {
      const project = placeFlag ? findProject(workspace.projects, placeFlag) : workspace.projects.find((p) => p.addr === about.project)
      if (!project) throw new BadRequest(`${about.label} is in no project, so --suggest issue needs --place: the project it would go to. Nothing was recorded.`)
      // A convert never changes the team (SPEC §6.15), so a project of another team could not take it.
      if (project.contentFolder !== about.team) throw new BadRequest(`${project.title} is in another team than ${about.label}, and making a To-do an issue keeps its team. Nothing was recorded.`)
      // One the project lists now (TYPES.md): settled before anything is written, so a wrong name records nothing.
      // Its refusal is said in this command's words: nothing is recorded.
      const named = () => {
        try {
          return findMilestone(project, project.milestones ?? [], milestoneFlag!)
        } catch (e) {
          if (e instanceof BadRequest) throw new BadRequest(e.message.replace(/Nothing was published\.$/, 'Nothing was recorded.'))
          throw e
        }
      }
      const milestone = milestoneFlag !== undefined ? named() : undefined
      place = { to: 'issue', project: project.addr, ...(milestone ? { milestone: milestone.id } : {}) }
      placeReads = placeLabel(place, project)
    } else if (suggest === 'new-project') {
      place = { to: 'new-project', title: placeFlag! }
    } else if (suggest === 'later') {
      place = { to: 'keep' }
    } else if (suggest === 'not') {
      place = { to: 'turn-down' }
    }
    if (place) placeReads ??= placeLabel(place)
    /*
      An answer the person you work for wrote in the conversation is their approval, as an answer in the session is
      (Miky, THE-24 kickoff). Who wrote it is the comment's signer, which the relay checked, never the name a reader
      sees beside it: names are self-set. Anyone else's comment stays Proposed, quoted.
    */
    let answeredBy: string | undefined
    if (answerId !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(answerId)) throw new BadRequest('--answer takes the comment\'s id, as `show` prints it. Nothing was recorded.')
      // A comment (NIP-22 `kind:1111`, how Ship's conversation is written), never another event that tags the file;
      // and the relay refuses a read that names no kinds.
      const [comment] = (await relayQuery(context)([{ kinds: [KIND_COMMENT], ids: [answerId] }] as never)) as { kind: number; pubkey: string; content: string; created_at: number; tags: string[][] }[]
      // In the conversation itself: its root (`A`, NIP-22), never a message elsewhere that only links the file (`a`, PEEKM-7).
      const on = comment?.tags.filter((t) => t[0] === 'A').map((t) => t[1]) ?? []
      const project = workspace.issues.find((issue) => issue.addr === about.addr)?.projectAddr
      if (!comment || comment.kind !== KIND_COMMENT || !on.some((addr) => addr === about.addr || addr === project)) {
        throw new BadRequest(`--answer ${answerId.slice(0, 8)}… is no comment in ${about.label}'s conversation or its project's. Nothing was recorded.`)
      }
      // Only the person this agent works for answers with approval; anyone else's answer is recorded as your call, Proposed.
      const owner = context.owner?.()
      if (owner && comment.pubkey === owner) answeredBy = owner
      // The entry links the comment, never copies it: an item points (record an-item-shows-its-source-as-marked…;
      // the project: "When that was a comment, the entry links it"). Their words stay where they wrote and edit them.
      const host = await fileLinkOf(context, about.addr, about.label)
      const day = new Date(comment.created_at * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      const said = `${answeredBy ? 'answered' : 'said'} in ${about.label}'s conversation, ${day}${host ? `: ${host}` : ''}`
      why = why ? `${why}; ${said}` : said
    }
    if (!why) throw new BadRequest('journal needs --why. Nothing was recorded.')
    const [by, ...more] = answeredBy ? [answeredBy] : byFlag === undefined ? [] : await askedToMention(context, byFlag)
    if (byFlag !== undefined && (!by || more.length)) throw new BadRequest(`--by names one person; "${byFlag}" named ${more.length + (by ? 1 : 0)}. Nothing was recorded.`)
    if (by === me) throw new BadRequest('--by names the person who decided; a call you made yourself is recorded without --by and stays Proposed. Nothing was recorded.')
    // Accepted on a person's word only when that person is the one this agent works for, the one in the
    // session: a name read in a comment or a page is not their approval (THE-29, docs/untrusted-content.md).
    if (by !== undefined) {
      const owner = context.owner?.()
      if (!owner) throw new BadRequest('--by needs to know whom this agent works for, and Estiva ID sent no owner with its token. Record it without --by, as your own call (Proposed). Nothing was recorded.')
      if (by !== owner) {
        throw new BadRequest(
          `--by takes only the person you work for (${owner.slice(0, 8)}…), whose answer in this session is the approval. ` +
            'A decision someone else made is accepted by them: record it without --by, quoting them in --text, and it stays Proposed. Nothing was recorded.',
        )
      }
    }

    // Warn before writing wider than where the words came from (record a-loop-reads-only-shared-memory…): never refuse.
    const reader = relayQuery(context)
    const folders = await listFolderRecords(reader)
    const team = folders.find((f) => f.id === about.team)
    if (!team) throw new BadRequest(`${about.label}'s team cannot be read here. Nothing was recorded.`)
    const places = (flagValue(args, 'from') ?? '').split(',').map((p) => p.trim()).filter(Boolean)
    const widerOk = args.flags['wider-ok']
    if (widerOk !== undefined && widerOk !== true) throw new BadRequest('--wider-ok takes no value: pass it alone, and only after the person said yes. Nothing was recorded.')
    if (places.length && widerOk !== true) {
      const target = await readersOf(reader, team)
      const here = team.name ?? team.id
      const reasons: string[] = []
      for (const place of places) {
        const source = await teamOfPlace(reader, folders, place)
        const wider = widerReaders(target, await readersOf(reader, source))
        if (!wider) continue
        const there = source.name ?? source.id
        if (wider.everyone) {
          reasons.push(`${here} is open to everyone in the company; ${there}, where these words came from, is read only by its members.`)
        } else {
          // Keys, not display names: a name is text its owner chose, and this is the message that asks for a yes.
          const who = `${wider.extra.length} more ${wider.extra.length === 1 ? 'person' : 'people'} (${wider.extra.map((key) => `${key.slice(0, 8)}…`).join(', ')})`
          reasons.push(`${here} is also read by ${who}, who cannot read ${there}, where these words came from.`)
        }
      }
      if (reasons.length) {
        throw new BadRequest(`Not recorded yet: ${reasons.join(' ')} Ask the person whether it may go there; if they say yes, run it again with --wider-ok.`)
      }
    }

    const decider = word === 'decision' ? (by ?? me) : undefined
    const status = word === 'update' || by ? 'accepted' : undefined
    const id = randomUUID()
    const address = `${KIND_HIGHLIGHT}:${me}:${id}`
    const head = (ms: number) => [['a', address], ['O', id], ['K', TYPE], ['h', team.id], ['ts', String(ms)]]

    const root = await context.signer.sign({
      kind: KIND_HIGHLIGHT,
      pubkey: me,
      created_at: Math.floor(Date.now() / 1000),
      content: '',
      tags: [['d', id], ['k', TYPE], ['h', team.id], ['set', 'title', title], ['set', 'word', word]],
    } as never)
    const first = await context.relay.publish(root as never)
    if (!first.ok) throw new BadRequest(`The relay refused the entry: ${first.reason ?? 'no reason given'}. Nothing was recorded.`)
    const rootId = (root as { id: string }).id
    const sign = (event: Parameters<Parameters<typeof writeChange>[0]['sign']>[0]) => context.signer.sign(event)
    const publish = (event: Parameters<Parameters<typeof writeChange>[0]['publish']>[0]) => context.relay.publish(event)
    const change = (input: { createdAtMs: number; field: string; value: string; prev: string }, more: string[][] = []) => ({
      kind: KIND_CHANGE, pubkey: me, created_at: Math.floor(input.createdAtMs / 1000), content: why,
      tags: [...head(input.createdAtMs), ['field', input.field], ['value', input.value], ['prev', input.prev], ...more],
    })
    // A half-written entry would stand in the team with a title and nothing it is about: delete it (SPEC §6.5).
    const partly = async (what: string, reason: string) => {
      const undone = await writeChange({
        field: 'deleted', value: 'true', prev: rootId,
        build: (input) => change({ ...input, field: 'deleted' }),
        sign, publish, query: reader, current: async () => undefined,
      }).catch(() => ({ ok: false as const }))
      return new BadRequest(
        undone.ok
          ? `The relay refused the entry's ${what}: ${reason}. Its start was deleted, so nothing was recorded; run it again.`
          : `The relay refused the entry's ${what}: ${reason}, and deleting its start failed too. ${address} stands with a title only, about nothing; say so to the person before running this again.`,
      )
    }
    if (text?.trim()) {
      const body = await describePlacing(context, '', undefined, text)
      const result = await writeChange({
        field: 'description',
        value: body.value,
        prev: rootId,
        ...(body.contentFormat ? { format: body.contentFormat } : {}),
        build: (input) => change({ ...input, field: 'description' }, input.format ? [['content-format', input.format]] : []),
        sign, publish, query: reader, current: async () => undefined,
      })
      if (!result.ok) throw await partly('text', 'refused' in result ? result.refused : 'a change crossed it')
    }

    const extra: Record<string, string[][]> = {
      about: [['o', about.id]],
      decider: decider ? [['p', decider]] : [],
      status: status ? [['stage', 'status', status]] : [],
    }
    const fields = [
      { field: 'about', value: about.id, prev: rootId },
      ...(decider ? [{ field: 'decider', value: decider, prev: rootId }] : []),
      ...(status ? [{ field: 'status', value: status, prev: rootId }] : []),
    ]
    const result = await writeChanges({
      fields,
      build: (input) => change(input, extra[input.field]),
      sign, publish, query: reader, current: async () => undefined,
    })
    if (!result.ok) throw await partly(fields.map((f) => f.field).join(', '), 'refused' in result ? result.refused : 'a change crossed it')

    /*
      The suggestion, beside the To-do and never on it (SPEC §6.16): a `kind:1853` this agent signs, its content
      the reason. It rests on the To-do's status and form, neither set yet, so both bases are none. A refusal
      leaves the To-do standing without one, and the answer says so in words a person reads.

      why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-suggestion-is-a-signed-statement-beside-the-item-and-an-accept-is-one-change-that-names-it.md
    */
    let suggested: { suggests: string; reason: string } | { suggestionNotRecorded: string } | Record<string, never> = {}
    if (place && placeReads && reason) {
      const unsigned = buildSuggestion({
        pubkey: me,
        file: { address, id, type: TYPE, team: team.id },
        answer: todoAnswer(place, { statusHead: '', formHead: '' }),
        reason,
        createdAtMs: Date.now(),
      })
      if (typeof unsigned === 'string') {
        suggested = { suggestionNotRecorded: `${unsigned} The To-do is recorded without a suggestion.` }
      } else {
        const sent = await context.relay.publish((await context.signer.sign(unsigned as never)) as never)
        suggested = sent.ok
          ? { suggests: placeReads, reason }
          : { suggestionNotRecorded: `${suggestionRefusal(sent.reason ?? 'the relay gave no reason')} The To-do is recorded without a suggestion.` }
      }
    }

    const names = await profilesOf(reader, [me, decider])
    const name = (key: string | undefined) => (key ? (names.get(key)?.name ?? `${key.slice(0, 8)}…`) : undefined)
    const reads = [
      WORD_LABELS[word],
      decider && decider !== me ? `Decided by ${name(decider)} · written by ${name(me)}` : decider ? `Decided and written by ${name(me)}` : `written by ${name(me)}`,
      status === 'accepted' ? 'Accepted' : 'Proposed',
    ].join(' · ')
    // The link the session names the entry by in its reply (THE-25). No app claims a highlight, and an
    // entry opens in the app of the file it is about (Miky, Journal project): its `/o/` link on the host
    // of the issue's or project's own link, where Ship opens it beside the project's Journal.
    // why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/every-app-shows-a-highlight-as-it-shows-a-conversation.md
    const host = await fileLinkOf(context, about.addr, about.label)
    // Never the highlight's own claimed host: no app owns the type, so any member's manifest could set it.
    const url = host ? `${new URL(host).origin}/o/${addrToNaddr(address)}` : undefined
    const quoted =
      answerId !== undefined && !answeredBy
        ? { note: 'That comment is not by the person you work for, so it is recorded as your call, Proposed, linking it: they, or whoever decides it, accept it on the Journal.' }
        : {}
    return { recorded: address, ...(url ? { url } : {}), reads, title, about: about.label, team: team.name ?? team.id, why, ...suggested, ...quoted }
  },
}

/** The most entries one Journal read names, as Ship's tab: a project's Journal holds tens, not hundreds. */
const MAX_ENTRIES = 300

/** One Journal entry as `show` prints it: what a session reads instead of a Decided or Progress line (THE-24). */
export interface JournalLine {
  word: Word
  title: string
  /** The status by its id; `proposed` while none was set, as Ship reads it. */
  status: string
  /** "Decided by X · written by Y", or "written by Y" for an Update. */
  reads: string
  /** Who set the current status, and when: "accepted by Miky, 30 Nov 2026", as Ship shows it (THE-27). */
  statusBy?: string
  /** While superseded: the title of the entry that replaced it (record a-replaced-decision-names-the-one-that-replaced-it). */
  replacedBy?: string
  /** The issue's ref, or the project's title, it is about. */
  about: string
  /** Why, and where it was said: the note of the change that set what it is about (SPEC §6.2). */
  why: string
  at: string
  url?: string
  address: string
  /** A To-do's suggestions, newest first: where it would go, why, and whether it still waits (SPEC §6.16). */
  suggestions?: SuggestionLine[]
  /** On a To-do a person kept (status `open`, Ship's Later): it is decided, not waiting (SCO-4). An agent's Open is not. */
  kept?: string
  /** On a To-do a person kept and then marked done (`resolved`): it leaves `todos`. An agent's Resolved does not. */
  done?: true
  /** A signal the project added from the page it was marked in (HIGH-7), read as the project's own entry. */
  added?: true
}

const tagOf = (event: { tags: string[][] }, name: string) => event.tags.find((t) => t[0] === name)?.[1]

/**
 * The Journal entries about these issues and projects, newest first: read as Ship's Journal tab reads them
 * (estiva-ship `useJournal.ts` `readJournal`). The changes that set what an entry is about carry the file's id
 * in `o` and the type in `K`; each names its entry by `a`, and the entries are then read by their fields.
 * `abouts` maps each file's id to how it is named in the answer.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-item-can-be-about-any-file-of-any-app-and-every-app-that-opens-that-file-shows-it.md
 */
export async function journalOf(
  context: AgentContext,
  abouts: ReadonlyMap<string, string>,
  host?: string,
  projectTitle?: (address: string) => ProjectNamed | undefined,
): Promise<JournalLine[]> {
  if (!abouts.size) return []
  const reader = relayQuery(context)
  const changes = (await reader([{ kinds: [KIND_CHANGE], '#o': [...abouts.keys()], '#K': [TYPE] }] as never)) as { created_at: number; tags: string[][] }[]
  const named = new Set<string>()
  for (const change of [...changes].sort((a, b) => b.created_at - a.created_at)) {
    const a = tagOf(change, 'a')
    if (tagOf(change, 'K') === TYPE && a?.startsWith(`${KIND_HIGHLIGHT}:`)) named.add(a)
  }
  // At most the newest named: a flood of changes naming made-up entries cannot make the one read too big.
  const addresses = [...named].slice(0, MAX_ENTRIES)
  if (!addresses.length) return []
  const files = await listFiles(loadQuery(context), { kinds: [KIND_HIGHLIGHT], '#d': addresses.map((a) => a.split(':')[2]) })
  const wanted = new Set(addresses)
  const entries = files.flatMap((file) => {
    const { root, fields } = file
    if (!wanted.has(file.address) || tagOf(root, 'k') !== TYPE) return []
    if (fields.deleted?.value === 'true' || fields.archived?.value === 'true') return []
    const onRoot = (field: string) => root.tags.find((t) => t[0] === 'set' && t[1] === field)?.[2]
    const word = (fields.word?.value ?? onRoot('word')) as Word | undefined
    const about = fields.about?.value
    if (!word || !WORDS.includes(word) || !about || !abouts.has(about)) return []
    return [{ file, word, about, decider: fields.decider?.value }]
  })
  const names = await profilesOf(reader, entries.flatMap(({ file, decider }) => [file.root.pubkey, decider, file.fields.status?.event.pubkey, file.fields.decider?.event.pubkey]))
  const name = (key: string) => names.get(key)?.name ?? `${key.slice(0, 8)}…`
  const titleOf = (file: (typeof files)[number]) => file.fields.title?.value ?? file.root.tags.find((t) => t[0] === 'set' && t[1] === 'title')?.[2] ?? ''
  const byD = new Map(files.map((file) => [tagOf(file.root, 'd'), file]))
  // Where each To-do would go, read beside it (SPEC §6.16): only To-dos carry a suggestion today.
  const idOf = (file: (typeof files)[number]) => tagOf(file.root, 'd') ?? ''
  const suggested = await suggestionsAbout(
    context,
    entries
      .filter(({ word }) => word === 'todo')
      .map(({ file }) => ({
        id: idOf(file),
        team: tagOf(file.root, 'h') ?? '',
        ...headsOf(file as never),
      })),
    projectTitle,
  )
  return entries
    .sort((a, b) => b.file.root.created_at - a.file.root.created_at || a.file.address.localeCompare(b.file.address))
    .map(({ file, word, about, decider }) => {
      const author = file.root.pubkey
      // Any team member can change a field: who named the decider is said when it was neither the writer nor the decider.
      const namer = file.fields.decider?.event.pubkey
      const named = namer && namer !== author && namer !== decider ? ` (named by ${name(namer)})` : ''
      const by = decider && decider !== author ? `Decided by ${name(decider)}${named} · written by ${name(author)}` : decider ? `Decided and written by ${name(author)}${named}` : `written by ${name(author)}`
      const status = file.fields.status
      const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      // The entry that replaced it, by its title where this read holds it (it is about the same files), else its id.
      const replacement = status?.value === 'superseded' ? file.fields.replacement?.value : undefined
      // A To-do is answered only by a person (record a-to-do-stays-a-simple-to-do…; a key whose profile says
      // `bot`, or that has none, answers nothing, as for a suggestion): an agent's Open or Resolved leaves it waiting.
      const signer = status ? names.get(status.event.pubkey) : undefined
      const byPerson = !!signer && signer.bot !== true
      const answered = word === 'todo' && byPerson && (status?.value === 'open' || status?.value === 'resolved')
      return {
        word,
        title: titleOf(file),
        status: status?.value ?? 'proposed',
        reads: by,
        ...(status ? { statusBy: `${status.value} by ${name(status.event.pubkey)}, ${day(status.event.created_at)}` } : {}),
        ...(replacement ? { replacedBy: byD.get(replacement) ? titleOf(byD.get(replacement)!) : replacement } : {}),
        about: abouts.get(about)!,
        why: file.fields.about?.event.content.trim() ?? '',
        at: new Date(file.root.created_at * 1000).toISOString(),
        ...(host ? { url: `${new URL(host).origin}/o/${addrToNaddr(file.address)}` } : {}),
        address: file.address,
        ...(suggested.has(idOf(file)) ? { suggestions: suggested.get(idOf(file))! } : {}),
        ...(answered && status?.value === 'open' ? { kept: 'for Later' } : {}),
        ...(answered && status?.value === 'resolved' ? { done: true as const } : {}),
      }
    })
}

/** Most changes one read of an added To-do's uses takes: its answers and the issues that list it (as Ship's tab). */
const MAX_USES = 500

/**
 * The signals a project added from a page (HIGH-7), read as the project's own entries, as Ship's tabs show them:
 * a Decision or an Update is decided by whoever pressed Add; a To-do waits until the project answers it beside its
 * add (`status:<d>` on the project, in its team, newer than the add), and leaves the To-dos while an issue of the
 * project's team, not deleted, lists it. The signal itself is never read for a status: it carries none (TYPES).
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-made-from-a-signal-lists-it-and-the-using-file-keeps-its-answer-beside-its-add.md
 */
export async function addedToProject(
  context: AgentContext,
  project: { addr: string; id: string; title: string; contentFolder: string },
  issues: readonly { addr: string; folder: string; deleted?: unknown }[],
  host?: string,
): Promise<JournalLine[]> {
  const query = loadQuery(context)
  const listed = (await topicList(query, project.addr, { fileKinds: [KIND_HIGHLIGHT] })).filter((l) => l.address?.startsWith(`${KIND_HIGHLIGHT}:`))
  if (!listed.length) return []
  const team = listed[0]!.entry.folder
  const files = (await listFiles(query, { kinds: [KIND_HIGHLIGHT], '#d': listed.map((l) => l.file) })).filter((f) => f.address.startsWith(`${KIND_HIGHLIGHT}:`))
  const onRoot = (file: (typeof files)[number], field: string) => file.root.tags.find((t) => t[0] === 'set' && t[1] === field)?.[2]
  const wordOf = (file: (typeof files)[number]) => (file.fields.word?.value ?? onRoot(file, 'word') ?? '').toLowerCase() as Word
  const todos = files.filter((f) => wordOf(f) === 'todo').map((f) => f.address.split(':')[2]!)
  const reader = relayQuery(context)
  const uses = todos.length ? ((await reader([{ kinds: [KIND_CHANGE], '#o': todos, '#h': [team], limit: MAX_USES }] as never)) as SignedEvent[]).filter((e) => e.kind === KIND_CHANGE) : []
  // The project's answers about each To-do, filed in its team.
  const statusChanges = uses.filter((e) => {
    const field = tagOf(e, 'field') ?? ''
    if (!field.startsWith('status:')) return false
    const d = field.slice('status:'.length)
    return tagOf(e, 'a') === project.addr && tagOf(e, 'O') === project.id && tagOf(e, 'h') === team && e.tags.some((t) => t[0] === 'o' && t[1] === d)
  })
  // The issues of the project's team whose newest entry lists each To-do (§6.14, §6.2).
  const held = (issue: string) => issues.some((i) => i.addr === issue && i.folder === team && !i.deleted)
  const madeAnIssue = new Set(listEntries(uses, () => team).filter((use) => use.listed && use.list.startsWith('30851:') && held(use.list)).map((use) => use.file))
  const byD = new Map(files.map((f) => [f.address.split(':')[2]!, f]))
  const names = await profilesOf(reader, [...listed.flatMap((l) => [l.entry.event.pubkey, byD.get(l.file)?.root.pubkey]), ...statusChanges.map((e) => e.pubkey)])
  const name = (key: string) => names.get(key)?.name ?? `${key.slice(0, 8)}…`
  // Only a person adds, and only a person answers a To-do (a key whose profile says `bot`, or that has none, does not).
  const isPerson = (key: string) => {
    const profile = names.get(key)
    return !!profile && profile.bot !== true
  }
  // The newest answer a person gave about each To-do; one older than the add is not its answer (below).
  const answers = new Map<string, SignedEvent>()
  for (const e of statusChanges) {
    if (!isPerson(e.pubkey)) continue
    const d = tagOf(e, 'field')!.slice('status:'.length)
    const seen = answers.get(d)
    if (!seen || byOrder(seen, e) < 0) answers.set(d, e)
  }
  const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  return listed.flatMap((l): JournalLine[] => {
    // The signal the add resolved to, by its whole address, as Ship reads it: a copy under the same id is not it.
    const file = byD.get(l.file)
    const word = file && wordOf(file)
    if (!file || file.address !== l.address || !word || !WORDS.includes(word)) return []
    if (file.fields.deleted?.value === 'true' || file.fields.archived?.value === 'true') return []
    if (word === 'todo' && madeAnIssue.has(l.file)) return []
    const add = l.entry.event
    if (!isPerson(add.pubkey)) return []
    const answer = answers.get(l.file)
    const current = answer && byOrder(answer, add) >= 0 ? answer : undefined
    const status = word !== 'todo' ? 'accepted' : current ? (tagOf(current, 'value') ?? 'proposed') : 'proposed'
    const setter = word === 'todo' ? current : add
    const byPerson = !!current
    return [
      {
        word,
        title: file.fields.title?.value ?? onRoot(file, 'title') ?? '',
        status,
        reads: `marked by ${name(file.root.pubkey)} on a page · added by ${name(add.pubkey)}`,
        ...(setter && status !== 'proposed' ? { statusBy: `${status} by ${name(setter.pubkey)}, ${day(setter.created_at)}` } : {}),
        about: project.title,
        why: 'added to the project from the page it was marked in',
        at: new Date(add.created_at * 1000).toISOString(),
        ...(host ? { url: `${new URL(host).origin}/o/${addrToNaddr(file.address)}` } : {}),
        address: file.address,
        added: true as const,
        ...(byPerson && status === 'open' ? { kept: 'for Later' } : {}),
        ...(byPerson && status === 'resolved' ? { done: true as const } : {}),
      },
    ]
  })
}

/**
 * A Journal read as `show` prints it: the Decisions and Updates as the Journal tab lists them, and beside
 * them the To-dos still open (ATO-5), so a kickoff reads what was parked with what was decided. A To-do is in
 * no list on screen until the Issues tab ships (Miky, 1 Dec); a rejected one is dropped, and one turned into
 * an issue is an issue, no longer read here. A kept one (`open`, Ship's Later) stays, marked `kept`, so a
 * kickoff reads it as decided and does not ask it again; a kept one done (`resolved`) is dropped (SCO-4).
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-to-do-stays-a-simple-to-do-kept-or-turned-down-on-a-highlights-statuses-and-later-is-ships-name.md
 */
export function journalAndTodos(entries: readonly JournalLine[]): { journal: JournalLine[]; todos: JournalLine[] } {
  return {
    journal: entries.filter((entry) => entry.word !== 'todo'),
    todos: entries.filter((entry) => entry.word === 'todo' && entry.status !== 'rejected' && !entry.done),
  }
}

/** The issue or project an entry is about, and the team it is filed in: the issue's own, or the project's. */
function aboutOf(
  workspace: Awaited<ReturnType<typeof loadWorkspace>>,
  reference: string,
): { id: string; addr: string; team: string; label: string; project?: string } {
  try {
    const issue = findIssue(workspace.issues, reference)
    return { id: issue.id, addr: issue.addr, team: issue.folder, label: issue.ref ?? issue.addr, ...(issue.projectAddr ? { project: issue.projectAddr } : {}) }
  } catch (issueMiss) {
    try {
      const project = findProject(workspace.projects, reference)
      return { id: project.id, addr: project.addr, team: project.contentFolder, label: project.title, project: project.addr }
    } catch {
      throw issueMiss
    }
  }
}
