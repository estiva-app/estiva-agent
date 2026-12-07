/**
 * A project's milestones and the milestone an issue is in, from the command
 * line (ISSU-2): the plan `show` prints, the milestone commands, and the
 * issue's `milestone` change that `create-issue` and `edit-issue` write.
 *
 * Every rule is interop's (`milestonesOf`, `issueMilestone`, the `plan*`
 * planners and `writeMilestoneChange`), the ones Ship's Issues tab reads and
 * writes by, so nothing here restates how a milestone is stored or ordered.
 * Ship's manifest declares no action for these fields: a milestone's fields
 * are named by its id, so the change is the one TYPES gives, built by interop.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-milestone-is-a-property-of-its-project-and-an-issue-names-the-one-it-is-in.md
 */
import {
  filesOf,
  milestonesOf,
  openFile,
  planAddMilestone,
  planIssueMilestone,
  planMilestoneNote,
  planMoveMilestone,
  planRemoveMilestone,
  planRenameMilestone,
  planRestoreMilestone,
  removedMilestonesOf,
  writeMilestoneChange,
  type FileFields,
  type Milestone,
} from '@estiva-app/interop'
import type { SignedEvent, UnsignedEvent } from '@estiva-app/protocol'
import { KIND_CHANGE } from '@estiva-app/conversation'
import { relayQuery } from '../act-on-file'
import { BadRequest, flagValue, type AgentCommand, type AgentContext, type ParsedArgs } from '../cli'
import { resolveMaybe } from '../resolve'
import { findProject } from './ship'
import { loadWorkspace, type Issue, type Project, type Workspace } from './ship-workspace'

/** How a milestone is named back: its number and its name, as Ship's bar shows them. */
export const milestoneLabel = (milestone: { number: number; name: string }): string => `${milestone.number}. ${milestone.name}`

/** What the plan calls the issues in no milestone (TYPES: Ship's name for the group, not a milestone). */
export const NO_MILESTONE = 'No milestone'

const MILESTONE_BY = {
  noun: 'milestone',
  exact: (milestone: Milestone) => [milestone.number ? String(milestone.number) : undefined, milestone.name, milestone.id],
  text: (milestone: Milestone) => milestone.name,
  label: (milestone: Milestone) => (milestone.number ? milestoneLabel(milestone) : `${milestone.name} (${milestone.id})`),
}

/**
 * The milestone a reference names among `milestones`: its number, its name
 * or a part of it, or its id. One that names none is refused with the list
 * the project has, so the next try can pick from it.
 */
export function findMilestone(project: Pick<Project, 'title'>, milestones: Milestone[], reference: string, removed = false): Milestone {
  const listed = milestones.map(MILESTONE_BY.label).join(', ')
  if (milestones.length === 0) {
    throw new BadRequest(
      removed
        ? `“${project.title}” has no removed milestone to put back. Nothing was published.`
        : `“${project.title}” has no milestones, so there is none to name. Nothing was published.`,
    )
  }
  const wanted = reference.trim()
  // A number names a place in the plan, never a part of a name: `4` on a plan of three is refused, not matched to "Q4".
  if (/^\d+$/.test(wanted)) {
    const exact = milestones.find((milestone) => (milestone.number && String(milestone.number) === wanted) || milestone.name === wanted)
    if (exact) return exact
    throw new BadRequest(`“${project.title}” has no ${removed ? 'removed ' : ''}milestone “${reference}”. It has: ${listed}. Nothing was published.`)
  }
  const found = resolveMaybe(milestones, wanted, MILESTONE_BY)
  if ('found' in found) return found.found
  if ('ambiguous' in found) throw new BadRequest(`${found.ambiguous}\nNothing was published.`)
  throw new BadRequest(`“${project.title}” has no ${removed ? 'removed ' : ''}milestone “${reference}”. It has: ${listed}. Nothing was published.`)
}

/** `none` or the empty string: the issue in no milestone. */
const isNone = (reference: string) => reference === 'none' || reference === ''

/**
 * The milestone id `--milestone` names on `project`, or `''` for none.
 * Settled before anything is written, so a wrong name publishes nothing.
 */
export function milestoneIdFor(project: Project | undefined, reference: string): string {
  if (isNone(reference)) return ''
  if (!project) throw new BadRequest('An issue in no project is in no milestone: --milestone takes only none here. Nothing was published.')
  return findMilestone(project, project.milestones ?? [], reference).id
}

const closed = (issue: Pick<Issue, 'stage'>) => issue.stage === 'done' || issue.stage === 'dropped'

/**
 * A project's plan as Ship's Issues tab lists it: each milestone in order with
 * its issues, open ones first in the order they were put in and closed ones
 * after (Miky, shaping), then the issues in none under No milestone. The first
 * milestone with open work is the one being built; one whose issues are all
 * closed is finished. Undefined for a project with no milestones, whose
 * issues list flat.
 */
export function planOf<T>(project: Pick<Project, 'milestones'>, issues: Issue[], print: (issue: Issue) => T) {
  const milestones = project.milestones ?? []
  if (milestones.length === 0) return undefined
  const into = new Map(milestones.map((milestone) => [milestone.id, [] as Issue[]]))
  const none: Issue[] = []
  // An archived issue is off the plan, as it is off every list: it neither counts nor makes a milestone the one being built.
  for (const issue of issues.filter((one) => !one.archived)) {
    const group = issue.milestone ? into.get(issue.milestone.id) : undefined
    if (group) group.push(issue)
    else none.push(issue)
  }
  const putIn = (a: Issue, b: Issue) => (a.milestone?.since ?? 0) - (b.milestone?.since ?? 0)
  let building = false
  const groups = milestones.map((milestone) => {
    const held = into.get(milestone.id)!
    const open = held.filter((issue) => !closed(issue)).sort(putIn)
    const done = held.filter(closed).sort(putIn)
    const state = open.length > 0 && !building ? 'being built' : held.length > 0 && open.length === 0 ? 'finished' : undefined
    if (state === 'being built') building = true
    return {
      milestone: milestoneLabel(milestone),
      ...(milestone.note ? { note: milestone.note } : {}),
      ...(state ? { state } : {}),
      // Ship's word for it: done and cancelled issues together, as its milestone ring counts them.
      progress: `${done.length} of ${held.length} done`,
      issues: [...open, ...done].map(print),
    }
  })
  return none.length > 0 ? [...groups, { milestone: NO_MILESTONE, issues: none.map(print) }] : groups
}

/** A file's fields read again after a refusal, as the relay holds them now. */
function reader(context: AgentContext, addr: string, title: string) {
  const [kind, pubkey, ...rest] = addr.split(':')
  return async () => {
    const file = await openFile(relayQuery(context), { kind: Number(kind), pubkey, d: rest.join(':') }, { text: false })
    if (!file) throw new BadRequest(`“${title}” could not be read again after the relay refused the change. Nothing was published.`)
    return file
  }
}

/**
 * One milestone change, planned on the file as read and planned again on what
 * is there after a `conflict:` (interop's `writeMilestoneChange`). Answers the
 * file as it stands after the change, folded locally, so the reply can print
 * the plan without another read.
 */
async function writeOne(
  context: AgentContext,
  file: FileFields,
  title: string,
  plan: (file: FileFields, createdAtMs: number) => UnsignedEvent | null,
): Promise<{ event?: SignedEvent; after: FileFields }> {
  let current = file
  const read = reader(context, file.address, title)
  const written = await writeMilestoneChange({
    file,
    read: async () => (current = await read()),
    plan,
    sign: (event) => context.signer.sign(event),
    publish: async (event) => {
      const answer = await context.relay.publish(event)
      return { ok: answer.ok, reason: answer.reason }
    },
  })
  if (!written.ok) throw new BadRequest(`The change to “${title}” was refused: ${written.refused}. Nothing was published.`)
  const after = written.event ? (filesOf([...current.events, written.event])[0] ?? current) : current
  return { event: written.event, after }
}

/** The project a milestone command names, with its fields and the team its changes go to. */
async function projectFor(context: AgentContext, args: ParsedArgs, command: string) {
  const reference = args.positional[0]
  if (!reference) throw new BadRequest(`${command} needs a project reference. Nothing was published.`)
  const state = await loadWorkspace(context)
  const project = findProject(state.projects, reference)
  const fields = state.fieldsOf(project.addr)
  if (!fields) throw new BadRequest(`“${project.title}” could not be read by its fields. Nothing was published.`)
  const folder = project.contentFolder
  if (!folder) throw new BadRequest(`“${project.title}” names no team for its record, so a change to it has nowhere to be published.`)
  return { state, project, fields, folder }
}

/** `--after <milestone>` or `--first`: `undefined` for neither (last, for a new one), `null` for first. */
function placeOf(project: Project, milestones: Milestone[], args: ParsedArgs, self?: string): string | null | undefined {
  const after = flagValue(args, 'after')
  const first = args.flags.first
  if (first !== undefined && first !== true) throw new BadRequest('--first takes no value. Nothing was published.')
  if (first && after !== undefined) throw new BadRequest('Pass --after or --first, not both. Nothing was published.')
  if (first) return null
  if (after === undefined) return undefined
  const found = findMilestone(project, milestones, after)
  if (found.id === self) throw new BadRequest(`A milestone cannot go after itself. Nothing was published.`)
  return found.id
}

/** The plan's milestones as one line each, for a write's answer. */
const listOf = (file: FileFields) => milestonesOf(file).map((milestone) => milestoneLabel(milestone) + (milestone.note ? ` — ${milestone.note}` : ''))

/** The issues of `project` whose `milestone` field names `id`, whatever their project lists now. */
function issuesNaming(state: Workspace, project: Project, id: string) {
  return state.issues.filter((issue) => issue.projectAddr === project.addr && !issue.archived && state.fieldsOf(issue.addr)?.fields.milestone?.value === id)
}

export const milestoneCommands: AgentCommand[] = [
  {
    name: 'add-milestone',
    signs: [KIND_CHANGE],
    summary: 'add a milestone to a project’s plan, last unless --after or --first places it',
    usage: 'add-milestone <project> --name "..." [--note "..."] [--after <milestone> | --first]',
    async run(context, args) {
      const name = flagValue(args, 'name')?.trim()
      if (!name) throw new BadRequest('add-milestone needs --name. Nothing was published.')
      const note = flagValue(args, 'note')?.trim()
      const { project, fields, folder } = await projectFor(context, args, 'add-milestone')
      const milestones = milestonesOf(fields)
      if (milestones.some((milestone) => milestone.name.toLowerCase() === name.toLowerCase())) {
        throw new BadRequest(`“${project.title}” already has a milestone “${name}”. Nothing was published.`)
      }
      const after = placeOf(project, milestones, args)
      let id = ''
      const { event, after: now } = await writeOne(context, fields, project.title, (file, at) => {
        const planned = planAddMilestone(context.signer.pubkey, at, {
          project: file,
          folder,
          name,
          ...(note ? { note } : {}),
          ...(after !== undefined ? { after } : {}),
          ...(id ? { id } : {}),
          why: `Add milestone “${name}”`,
        })
        id = planned.id
        return planned.change
      })
      const added = milestonesOf(now).find((milestone) => milestone.id === id)
      return {
        added: added ? milestoneLabel(added) : name,
        project: { title: project.title, addr: project.addr },
        milestones: listOf(now),
        eventId: event?.id,
      }
    },
  },
  {
    name: 'edit-milestone',
    signs: [KIND_CHANGE],
    summary: 'rename a project’s milestone, change its note, or move it in the plan — one change each',
    usage: 'edit-milestone <project> <milestone> [--name "..."] [--note "..."] [--after <milestone> | --first]',
    async run(context, args) {
      const reference = args.positional[1]
      if (!reference) throw new BadRequest('edit-milestone needs the milestone: its number, its name or part of it. Nothing was published.')
      const name = flagValue(args, 'name')?.trim()
      const note = flagValue(args, 'note')
      if (name === '') throw new BadRequest('--name cannot be empty. Nothing was published.')
      const { project, fields, folder } = await projectFor(context, args, 'edit-milestone')
      const milestones = milestonesOf(fields)
      const milestone = findMilestone(project, milestones, reference)
      const after = placeOf(project, milestones, args, milestone.id)
      if (name === undefined && note === undefined && after === undefined) {
        throw new BadRequest('edit-milestone needs at least one of --name, --note, --after or --first. Nothing was published.')
      }
      if (name && milestones.some((other) => other.id !== milestone.id && other.name.toLowerCase() === name.toLowerCase())) {
        throw new BadRequest(`“${project.title}” already has a milestone “${name}”. Nothing was published.`)
      }
      const label = milestoneLabel(milestone)
      const applied: { change: string; eventId?: string }[] = []
      let file = fields
      const step = async (change: string, plan: (file: FileFields, at: number) => UnsignedEvent | null) => {
        try {
          const { event, after: now } = await writeOne(context, file, project.title, plan)
          file = now
          applied.push({ change: event ? change : `${change}: already so, nothing sent`, ...(event ? { eventId: event.id } : {}) })
        } catch (error) {
          if (applied.length === 0 || !(error instanceof BadRequest)) throw error
          throw new BadRequest(`${error.message.replace(/ Nothing was published\.$/, '')}. Already published and standing: ${applied.map((each) => each.change).join(', ')}.`)
        }
      }
      if (name !== undefined) await step(`renamed to “${name}”`, (now, at) => planRenameMilestone(context.signer.pubkey, at, { project: now, folder, id: milestone.id, name, why: `Rename milestone ${label} to “${name}”` }))
      if (note !== undefined) await step(note.trim() ? 'note set' : 'note cleared', (now, at) => planMilestoneNote(context.signer.pubkey, at, { project: now, folder, id: milestone.id, note: note.trim(), why: `Note on milestone ${label}` }))
      if (after !== undefined) {
        const where = after === null ? 'first' : `after ${milestoneLabel(milestones.find((one) => one.id === after)!)}`
        await step(`moved ${where}`, (now, at) => planMoveMilestone(context.signer.pubkey, at, { project: now, folder, id: milestone.id, after, why: `Move milestone ${label} ${where}` }))
      }
      const now = milestonesOf(file).find((one) => one.id === milestone.id)
      return {
        milestone: now ? milestoneLabel(now) : label,
        project: { title: project.title, addr: project.addr },
        applied,
        milestones: listOf(file),
      }
    },
  },
  {
    name: 'remove-milestone',
    signs: [KIND_CHANGE],
    summary: 'take a milestone off a project’s plan — its issues move to No milestone; --restore puts it back',
    usage: 'remove-milestone <project> <milestone> [--restore]',
    async run(context, args) {
      const reference = args.positional[1]
      if (!reference) throw new BadRequest('remove-milestone needs the milestone: its number, its name or part of it. Nothing was published.')
      const restore = args.flags.restore
      if (restore !== undefined && restore !== true) throw new BadRequest('--restore takes no value. Nothing was published.')
      const { state, project, fields, folder } = await projectFor(context, args, 'remove-milestone')
      if (restore) {
        const milestone = findMilestone(project, removedMilestonesOf(fields), reference, true)
        const { event, after } = await writeOne(context, fields, project.title, (now, at) =>
          planRestoreMilestone(context.signer.pubkey, at, { project: now, folder, id: milestone.id, why: `Put back milestone “${milestone.name}”` }),
        )
        const back = milestonesOf(after).find((one) => one.id === milestone.id)
        const held = issuesNaming(state, project, milestone.id).length
        return {
          restored: back ? milestoneLabel(back) : milestone.name,
          project: { title: project.title, addr: project.addr },
          milestones: listOf(after),
          ...(held ? { note: `Its ${held} issue${held === 1 ? '' : 's'} not placed elsewhere since ${held === 1 ? 'is' : 'are'} in it again.` } : {}),
          eventId: event?.id,
        }
      }
      const milestone = findMilestone(project, milestonesOf(fields), reference)
      const held = state.issues.filter((issue) => issue.projectAddr === project.addr && issue.milestone?.id === milestone.id && !issue.archived).length
      const { event, after } = await writeOne(context, fields, project.title, (now, at) =>
        planRemoveMilestone(context.signer.pubkey, at, { project: now, folder, id: milestone.id, why: `Remove milestone ${milestoneLabel(milestone)}` }),
      )
      return {
        removed: milestoneLabel(milestone),
        project: { title: project.title, addr: project.addr },
        milestones: listOf(after),
        note: held
          ? `Its ${held} issue${held === 1 ? '' : 's'} moved to ${NO_MILESTONE}. remove-milestone --restore puts it back with them.`
          : 'It held no issues. remove-milestone --restore puts it back.',
        eventId: event?.id,
      }
    },
  },
]

/**
 * Put an issue into a milestone of the project it is under, or into none
 * (`id` = ''): one `milestone` change, planned by interop. Undefined when it
 * is already so.
 */
export async function writeIssueMilestone(
  context: AgentContext,
  issue: { addr: string; title: string; folder: string },
  issueFields: FileFields,
  projectFields: FileFields,
  id: string,
  why: string,
): Promise<SignedEvent | undefined> {
  const { event } = await writeOne(context, issueFields, issue.title, (file, at) =>
    planIssueMilestone(context.signer.pubkey, at, { issue: file, folder: issue.folder, project: projectFields, id, why }),
  )
  return event
}

/** An issue's fields opened from the relay: a new issue's, just created. */
export async function openIssue(context: AgentContext, addr: string, title: string): Promise<FileFields> {
  return reader(context, addr, title)()
}

/**
 * The `milestone` field to set beside a move's `project` change, as a change
 * of its own on the same file, in the same team, at the same moment: the
 * move's tags with the field, value and `prev` swapped, so `combineChanges`
 * makes them one change. An app that knows milestones empties it on a move
 * (TYPES `osnova.issue`), or sets the new project's when one is named.
 */
export function milestoneBeside(move: UnsignedEvent, id: string, issueFields: FileFields | undefined, rootId: string): UnsignedEvent {
  const prev = issueFields?.fields.milestone?.id ?? issueFields?.forms[0]?.id ?? rootId
  const kept = move.tags.filter((tag) => !['field', 'value', 'prev', 'A', 'stage', 'set'].includes(tag[0]))
  return { ...move, tags: [...kept, ['field', 'milestone'], ['value', id], ['prev', prev]] }
}
