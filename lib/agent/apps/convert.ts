/**
 * `ship convert`: turn a To-do into an issue, or the issue back into the To-do it was (ATO-5, SPEC §6.15).
 *
 * The same file keeps its id, so its link, conversation, unread state and history stay. A convert is one
 * `kind:1851` change setting `form` to the target form's address and every value the target shows, mapped
 * by the type directory (TYPES.md, "A To-do becomes an issue by converting"); readers never map. A form the
 * file has not had yet gets its empty first record just before it. The relay checks the rest: same team,
 * a signer who may edit it, the change following the current `form`.
 *
 * Claude converts only when a person says so (Miky, 1 Dec): `--by` is the person this agent works for,
 * who said it in the session, and the change's note names them, so the file's history says who decided.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-converts-in-place-keeps-every-form-it-has-had-and-can-be-turned-back.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-to-do-is-a-word-of-a-highlight-and-becomes-an-issue-by-converting.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-agents-change-says-why-in-its-note.md
 */
import { KIND_CHANGE } from '@estiva-app/conversation'
import { addrToNaddr } from '@estiva-app/protocol'
import { combineChanges, readHistory, type FileChange, type FileFields, type QueryFn } from '@estiva-app/interop'
import { loadQuery, relayQuery } from '../act-on-file'
import { BadRequest, flagValue, type AgentCommand, type AgentContext } from '../cli'
import { addressesOfUrl, fileLinkOf } from '../links'
import { askedToMention } from '../mentions'
import { profilesOf } from '../profiles'
import { addressOfReference, fileIdOfReference, openById } from './converted'
import { findIssue } from './ship'
import { KIND, loadWorkspace, type Workspace } from './ship-workspace'

const KIND_HIGHLIGHT = 30852
const TYPE_OF: Record<number, string> = { [KIND.ISSUE]: 'osnova.issue', [KIND_HIGHLIGHT]: 'osnova.highlight' }
/** The stage each default status carries (TYPES), for a status whose change named none. */
const STAGE_OF: Record<string, string> = { todo: 'open', in_progress: 'started', done: 'done', cancelled: 'dropped', proposed: 'proposed', rejected: 'dropped' }
/** A To-do's statuses and their stages (TYPES `osnova.highlight`), for a turn-back whose last status change carried none: an issue's `open` would be another thing. */
const TODO_STAGE_OF: Record<string, string> = { proposed: 'proposed', open: 'accepted', resolved: 'done', rejected: 'dropped' }
/** What a form is when it first becomes current: an issue is To do (Miky, 1 Dec); a To-do is Proposed. */
const FIRST_STATUS = { issue: { value: 'todo', stage: 'open' }, todo: { value: 'proposed', stage: 'proposed' } }

type Status = { value: string; stage?: string }
const tagOf = (event: { tags: string[][] }, name: string) => event.tags.find((t) => t[0] === name)?.[1]
const addressOf = (form: { kind: number; pubkey: string; tags: string[][] }) => `${form.kind}:${form.pubkey}:${tagOf(form, 'd')}`

/** Whether a form is a To-do: a highlight whose word, the field or the first record's seed, is `todo`. */
export function isTodo(file: FileFields, form: FileFields['root']): boolean {
  if (form.kind !== KIND_HIGHLIGHT || tagOf(form, 'k') !== 'osnova.highlight') return false
  const word = file.fields.word?.value ?? form.tags.find((t) => t[0] === 'set' && t[1] === 'word')?.[2]
  return word === 'todo'
}

/**
 * The status a form last had while it was current, from the file's whole history (SPEC §6.15: a turn-back
 * sets a status that means nothing in the target's vocabulary back to the value it had then). A convert's
 * status belongs to the form it names; any other change's to the form current when it was written.
 */
export function lastStatusOf(history: readonly FileChange[], firstForm: string, target: string): Status | undefined {
  let current = firstForm
  let last: Status | undefined
  const byChange = new Map<string, FileChange[]>()
  for (const line of history) byChange.set(line.id, [...(byChange.get(line.id) ?? []), line])
  for (const lines of byChange.values()) {
    const after = lines.find((line) => line.field === 'form')?.value ?? current
    const status = lines.find((line) => line.field === 'status')
    if (status && after === target) last = { value: status.value, ...(status.stage ? { stage: String(status.stage) } : {}) }
    current = after
  }
  return last
}

/** The next ref under a project's key, counting every issue this read sees, as Ship numbers one (SHI-4). */
export function nextRefOf(key: string, refs: readonly (string | undefined)[]): string {
  const used = refs
    .filter((ref): ref is string => !!ref && ref.startsWith(`${key}-`))
    .map((ref) => Number.parseInt(ref.slice(key.length + 1), 10))
    .filter((n) => Number.isFinite(n))
  return `${key}-${used.length ? Math.max(...used) + 1 : 1}`
}

/** The project a To-do's `about` places the issue in: that project, or the issue's current project (Miky, 1 Dec). */
function projectOfAbout(state: Workspace, about: string | undefined) {
  if (!about) return undefined
  const project = state.projects.find((one) => one.id === about)
  if (project) return project
  const issue = state.issues.find((one) => one.id === about)
  return issue?.projectAddr ? state.projects.find((one) => one.addr === issue.projectAddr) : undefined
}

/** The file a reference names: a To-do's link, address or `naddr`, an issue's link, ref or short id. */
async function fileIdOf(context: AgentContext, state: () => Promise<Workspace>, reference: string): Promise<string> {
  const address =
    addressOfReference(reference) ??
    (/^https?:\/\//.test(reference.trim()) ? (await addressesOfUrl(context, reference.trim())).find((one) => fileIdOfReference(one)) : undefined)
  const id = fileIdOfReference(address ?? reference)
  if (id) return id
  return findIssue((await state()).issues, reference).id
}

export const convertCommand: AgentCommand = {
  name: 'convert',
  signs: [KIND.ISSUE, KIND_CHANGE],
  summary: 'turn a To-do into an issue, or the issue back into its To-do, when a person says so',
  usage:
    'convert <To-do link|address, or with --back the issue> --by <key|npub|handle (the person you work for, who said so)> ' +
    '--why "where they said so" [--assign <key|npub|handle|me>] [--back]',
  async run(context, args) {
    const [reference] = args.positional
    if (!reference) throw new BadRequest('convert needs the To-do (its link or address), or with --back the issue. Nothing was converted.')
    const back = args.flags.back
    if (back !== undefined && back !== true) throw new BadRequest('--back takes no value. Nothing was converted.')
    const byFlag = flagValue(args, 'by')
    // A convert is a person's call, never the agent's own (Miky, 1 Dec): no one named, nothing written.
    if (!byFlag) {
      throw new BadRequest(
        `convert needs --by: the person who said to ${back ? 'turn it back into a To-do' : 'make it an issue'}. Claude converts a file only when a person says so, and its history names them. Nothing was converted.`,
      )
    }
    const why = flagValue(args, 'why')?.trim()
    if (!why) throw new BadRequest('convert needs --why: "said in a Claude session, <date>". Nothing was converted.')
    // Their word in this session, never a comment: nothing here reads who signed one, so a link cannot stand for them.
    if (/https?:\/\/|nostr:/i.test(why)) {
      throw new BadRequest('--why is where the person you work for said so in this session, "said in a Claude session, <date>", not a link: a comment cannot stand for their word. Nothing was converted.')
    }
    const assignFlag = flagValue(args, 'assign')
    if (back && assignFlag !== undefined) throw new BadRequest('--assign is for an issue; a To-do has no assignee. Nothing was converted.')

    const me = context.signer.pubkey
    const [by, ...more] = await askedToMention(context, byFlag)
    if (!by || more.length) throw new BadRequest(`--by names one person; "${byFlag}" named ${more.length + (by ? 1 : 0)}. Nothing was converted.`)
    // Only the person in the session: a name read in a comment or a page is not their word (docs/untrusted-content.md).
    const owner = context.owner?.()
    if (!owner) throw new BadRequest('--by needs to know whom this agent works for, and Estiva ID sent no owner with its token. Nothing was converted.')
    if (by !== owner) {
      throw new BadRequest(`--by takes only the person you work for (${owner.slice(0, 8)}…), who said so in this session. Ask them. Nothing was converted.`)
    }
    const [assignee, ...others] = assignFlag === undefined ? [] : assignFlag === 'me' ? [me] : await askedToMention(context, assignFlag)
    if (assignFlag !== undefined && (!assignee || others.length)) throw new BadRequest(`--assign names one person; "${assignFlag}" named ${others.length + (assignee ? 1 : 0)}. Nothing was converted.`)

    const query: QueryFn = loadQuery(context)
    let workspace: Promise<Workspace> | undefined
    const state = () => (workspace ??= loadWorkspace(context, query))
    const id = await fileIdOf(context, state, reference)
    const file = await openById(query, id)
    if (!file) throw new BadRequest(`Nothing readable holds ${reference}. Nothing was converted.`)
    if (file.fields.deleted?.value === 'true') throw new BadRequest('It is deleted: restore it first. Nothing was converted.')
    // Every form the file has had, by its id (§6.15: a read by `#d` returns them all), its first form first,
    // in its team only: an open read holds only those its filter picked.
    const team = tagOf(file.root, 'h')
    const held = (await query([{ kinds: [KIND.ISSUE, KIND_HIGHLIGHT, 30840, 30842], '#d': [id] }])) as FileFields['root'][]
    const forms = [...new Map([...file.forms, ...held].filter((form) => tagOf(form, 'h') === team).map((form) => [addressOf(form), form])).values()]
      // Only a To-do becomes an issue, so on a tie (both made in one second) the To-do is the first form.
      .sort((a, b) => a.created_at - b.created_at || Number(b.kind === KIND_HIGHLIGHT) - Number(a.kind === KIND_HIGHLIGHT))
    const firstForm = forms[0] ?? file.root
    if (!team) throw new BadRequest('It names no team, so it takes no other form (SPEC §6.15). Nothing was converted.')
    const current = file.root
    const title = file.fields.title?.value ?? forms.map((form) => form.tags.find((t) => t[0] === 'set' && t[1] === 'title')?.[2]).find(Boolean) ?? ''

    // The form it becomes: the issue form it had, else a new one by this signer; with --back, the To-do it was.
    // The relay keeps one form of a type per file, shaped as the first (same `h`, `writers`), so one already held is the one a convert names.
    const todoForm = forms.find((form) => isTodo(file, form))
    const issueForm = forms.find((form) => form.kind === KIND.ISSUE)
    if (back) {
      if (current.kind !== KIND.ISSUE) throw new BadRequest('It is not an issue now, so there is nothing to turn back. Nothing was converted.')
      if (!todoForm) throw new BadRequest('It was never a To-do, so there is no To-do to turn it back into. Nothing was converted.')
    } else {
      if (current.kind === KIND.ISSUE) throw new BadRequest('It is an issue already. Nothing was converted.')
      if (!isTodo(file, current)) throw new BadRequest('Only a To-do becomes an issue (TYPES, "A To-do becomes an issue by converting"). Nothing was converted.')
    }
    const target = back ? addressOf(todoForm!) : issueForm ? addressOf(issueForm) : `${KIND.ISSUE}:${me}:${id}`

    // The values the target form shows (TYPES), each following its field's current change, else the file's first form.
    const history = await readHistory(query, { kind: current.kind, pubkey: current.pubkey, d: id })
    const before = lastStatusOf(history, addressOf(firstForm), target)
    const status = before ?? (back ? FIRST_STATUS.todo : FIRST_STATUS.issue)
    const sets: { field: string; value: string; more?: string[][] }[] = [
      { field: 'form', value: target },
      { field: 'title', value: title },
      ...(file.fields.summary?.value ? [{ field: 'summary', value: file.fields.summary.value }] : []),
      { field: 'status', value: status.value, more: [['stage', 'status', status.stage ?? (back ? TODO_STAGE_OF : STAGE_OF)[status.value] ?? (back ? 'proposed' : 'open')]] },
    ]
    let project: Awaited<ReturnType<typeof projectOfAbout>>
    if (!back) {
      project = projectOfAbout(await state(), file.fields.about?.value)
      const was = file.fields.project?.value ?? ''
      // A move names its new parent twice (§7.3), so the issue is found under its project.
      if (project && project.addr !== was) sets.push({ field: 'project', value: project.addr, more: [['A', project.addr]] })
      if (!project && was) sets.push({ field: 'project', value: '' })
      const ref = file.fields.ref?.value
      const key = project?.key
      // A ref stays taken (§6.15): one it had under this key is kept; a new project's key gets the next number.
      if (key && !(ref && ref.startsWith(`${key}-`))) sets.push({ field: 'ref', value: nextRefOf(key, (await state()).issues.map((issue) => issue.ref)) })
      // Whoever the person names, else nobody; one assigned while it was an issue before stays (§6.15).
      if (assignee !== undefined) sets.push({ field: 'assignee', value: assignee, more: [['p', assignee]] })
    }

    const names = await profilesOf(relayQuery(context), [by, assignee, file.fields.assignee?.value || undefined])
    const name = (key: string) => names.get(key)?.name ?? `${key.slice(0, 8)}…`
    const note = `${name(by)} asked to ${back ? 'turn it back into a To-do' : 'make it an issue'}: ${why}`

    // A form the file has not had yet: its empty first record, just before the convert (§6.15).
    if (!back && !issueForm) {
      const writers = firstForm.tags.find((t) => t[0] === 'writers')
      const form = await context.signer.sign({
        kind: KIND.ISSUE,
        pubkey: me,
        created_at: Math.floor(Date.now() / 1000),
        content: '',
        tags: [['d', id], ['h', team], ...(writers ? [writers] : [])],
      } as never)
      const written = await context.relay.publish(form as never)
      if (!written.ok) throw new BadRequest(`The relay refused the issue form: ${written.reason ?? 'no reason given'}. Nothing was converted.`)
    }

    const ms = Date.now()
    const changes = sets.map(({ field, value, more = [] }) => ({
      kind: KIND_CHANGE,
      pubkey: me,
      created_at: Math.floor(ms / 1000),
      content: note,
      tags: [
        ['a', addressOf(current)], ['O', id], ['K', TYPE_OF[current.kind]], ['h', team], ['ts', String(ms)],
        ['field', field], ['value', value], ['prev', (field === 'form' ? file.fields.form : file.fields[field])?.event.id ?? firstForm.id],
        ...more,
      ],
    }))
    const combined = combineChanges(changes as never)
    if (typeof combined === 'string') throw new BadRequest(`The convert could not be written: ${combined}. Nothing was converted.`)
    const signed = await context.signer.sign(combined as never)
    const result = await context.relay.publish(signed as never)
    if (!result.ok) {
      const raced = /^conflict: form/.test(result.reason ?? '')
      throw new BadRequest(
        raced
          ? `Someone converted it since it was read (${result.reason}). Nothing was converted: show it again and ask the person whether it still should be.`
          : `The relay refused the convert: ${result.reason ?? 'no reason given'}. Nothing was converted.`,
      )
    }

    // A To-do opens in the app of what it is about, as `journal` links one: no app claims a highlight, so its
    // `/o/` link goes on the host of the issue it was (Ship, beside its project; ATO-4).
    const issueLink = back ? await fileLinkOf(context, addressOf(current), title) : undefined
    const url = back ? (issueLink ? `${new URL(issueLink).origin}/o/${addrToNaddr(target)}` : undefined) : await fileLinkOf(context, target, title)
    const ref = sets.find((one) => one.field === 'ref')?.value ?? (back ? undefined : file.fields.ref?.value)
    const assigned = assignee ?? (back ? undefined : file.fields.assignee?.value || undefined)
    return {
      converted: back ? 'issue → To-do' : 'To-do → issue',
      addr: target,
      short: id.slice(0, 8),
      ...(url ? { url } : {}),
      title,
      status: status.value,
      ...(back
        ? {}
        : {
            ...(ref ? { ref } : {}),
            project: project?.title ?? 'none: it was about no project or issue of one',
            assignee: assigned ? name(assigned) : 'nobody',
          }),
      note,
      eventId: (signed as { id: string }).id,
    }
  },
}
