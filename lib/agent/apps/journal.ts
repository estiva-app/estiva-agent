/**
 * `ship journal`: record a Decision or an Update on a project's Journal (THE-29).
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
import { KIND_CHANGE } from '@estiva-app/conversation'
import { addrToNaddr } from '@estiva-app/protocol'
import { folderOf, listFolderRecords, writeChange, writeChanges, type FolderRecord, type QueryFn } from '@estiva-app/interop'
import { loadQuery, relayQuery } from '../act-on-file'
import { describePlacing } from '../attachments'
import { BadRequest, flagValue, type AgentCommand } from '../cli'
import { fileLinkOf } from '../links'
import { askedToMention } from '../mentions'
import { profilesOf } from '../profiles'
import { findIssue, findProject } from './ship'
import { loadWorkspace } from './ship-workspace'

export const KIND_HIGHLIGHT = 30852
const TYPE = 'osnova.highlight'
const WORDS = ['decision', 'update'] as const
type Word = (typeof WORDS)[number]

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
  summary: 'record a Decision or an Update on the Journal of the project an issue is in',
  usage:
    'journal --word decision|update --about <issue|project ref> --title "..." --why "where it was said" [--text "..."] ' +
    '[--by <key|npub|handle> (the person who decided; else the call is yours and stays Proposed)] [--from <team|file address>[,…]] [--wider-ok]',
  async run(context, args) {
    const word = flagValue(args, 'word') as Word | undefined
    if (!word || !WORDS.includes(word)) throw new BadRequest('journal needs --word decision or --word update. Nothing was recorded.')
    const title = flagValue(args, 'title')?.trim()
    if (!title) throw new BadRequest('journal needs --title, one line. Nothing was recorded.')
    const why = flagValue(args, 'why')?.trim()
    if (!why) {
      throw new BadRequest('journal needs --why: where it was decided or what happened, a comment link or "said in a Claude session, <date>". Nothing was recorded.')
    }
    const aboutRef = flagValue(args, 'about')
    if (!aboutRef) throw new BadRequest('journal needs --about: the issue or project it is about. Nothing was recorded.')
    const byFlag = flagValue(args, 'by')
    if (byFlag !== undefined && word !== 'decision') throw new BadRequest('--by names who decided, so it goes with --word decision. Nothing was recorded.')
    const text = flagValue(args, 'text')

    const query = loadQuery(context)
    const workspace = await loadWorkspace(context, query)
    const about = aboutOf(workspace, aboutRef)
    const me = context.signer.pubkey
    const [by, ...more] = byFlag === undefined ? [] : await askedToMention(context, byFlag)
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

    const names = await profilesOf(reader, [me, decider])
    const name = (key: string | undefined) => (key ? (names.get(key)?.name ?? `${key.slice(0, 8)}…`) : undefined)
    const reads = [
      word === 'decision' ? 'Decision' : 'Update',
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
    return { recorded: address, ...(url ? { url } : {}), reads, title, about: about.label, team: team.name ?? team.id, why }
  },
}

/** The issue or project an entry is about, and the team it is filed in: the issue's own, or the project's. */
function aboutOf(workspace: Awaited<ReturnType<typeof loadWorkspace>>, reference: string): { id: string; addr: string; team: string; label: string } {
  try {
    const issue = findIssue(workspace.issues, reference)
    return { id: issue.id, addr: issue.addr, team: issue.folder, label: issue.ref ?? issue.addr }
  } catch (issueMiss) {
    try {
      const project = findProject(workspace.projects, reference)
      return { id: project.id, addr: project.addr, team: project.contentFolder, label: project.title }
    } catch {
      throw issueMiss
    }
  }
}
