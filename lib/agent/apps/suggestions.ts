/**
 * The suggestions about a file, as `show` prints them (SPEC §6.16): where Claude or anyone would put a To-do,
 * why, and what became of it. A suggestion is a `kind:1853` beside the file, never a field of it; whether it
 * still waits is read from the file's own changes and the statements about it, by interop's
 * `suggestionsFor`, the reader every app uses.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-suggestion-is-a-signed-statement-beside-the-item-and-an-accept-is-one-change-that-names-it.md
 */
import { KIND_CHANGE } from '@estiva-app/conversation'
import type { SignedEvent } from '@estiva-app/protocol'
import { KIND_SUGGESTION, suggestionsFor, todoPlaceOf } from '@estiva-app/interop'
import { relayQuery } from '../act-on-file'
import type { AgentContext } from '../cli'
import { profilesOf } from '../profiles'

const KIND_ASSERTION = 9101
/** The most suggestions one read takes: a file has a handful, and a flood of them cannot make the read too big. */
const MAX_SUGGESTIONS = 200

/** A file whose suggestions are read: its id, its team, and each field's current change (`status`, `form`). */
export interface SuggestedAbout {
  id: string
  team: string
  heads: ReadonlyMap<string, string>
  /** The id of its first record, which a field no change has set is read at. */
  first?: string
}

/** A file's heads as interop's file reads hold them: each field's current change, and its first record. */
export function headsOf(file: { root: { id?: string }; fields: Record<string, { event: { id: string } } | undefined> }): Pick<SuggestedAbout, 'heads' | 'first'> {
  return {
    heads: new Map(Object.entries(file.fields).flatMap(([field, held]) => (held ? [[field, held.event.id] as [string, string]] : []))),
    ...(file.root.id ? { first: file.root.id } : {}),
  }
}

/**
 * One file's suggestions where its heads are not at hand (an issue as Ship's list read holds it): the heads
 * are read by `open` only when a suggestion exists, so a file nobody suggested anything about costs one read.
 */
export async function suggestionsOfOne(
  context: AgentContext,
  file: { id: string; team: string },
  open: () => Promise<Pick<SuggestedAbout, 'heads' | 'first'> | undefined>,
  projectTitle?: ProjectTitle,
): Promise<SuggestionLine[]> {
  const reader = relayQuery(context)
  const any = (await reader([{ kinds: [KIND_SUGGESTION], '#O': [file.id], limit: 1 }] as never)) as SignedEvent[]
  if (!any.length) return []
  const opened = await open()
  return (await suggestionsAbout(context, [{ ...file, heads: opened?.heads ?? new Map(), ...(opened?.first ? { first: opened.first } : {}) }], projectTitle)).get(file.id) ?? []
}

/** One suggestion as `show` prints it. */
export interface SuggestionLine {
  /** Where it would go, as Ship says it: "Add to <project>", "Start a new project, <title>", "Later", "Not doing". */
  suggests: string
  reason: string
  by: string
  /** "waiting", "accepted by Miky, 4 Dec 2026", "turned down by Miky, 4 Dec 2026", or why it is no longer offered. */
  state: string
  at: string
  id: string
}

/** A project's title by its address, read lazily where the caller has no workspace at hand. */
export type ProjectTitle = (address: string) => string | undefined | Promise<string | undefined>

const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/**
 * Each file's suggestions, newest first, by the file's id. Taken-back and replaced ones are left out, as
 * every app leaves them out. `projectTitle` names a project by its address, for "Add to <project>".
 *
 * Only a person's answer counts here (TYPES.md, our own rule): a change or a statement signed by a key whose
 * profile says it is an agent's answers nothing. Three reads, the last two only when a suggestion exists.
 */
export async function suggestionsAbout(
  context: AgentContext,
  files: readonly SuggestedAbout[],
  projectTitle: ProjectTitle = () => undefined,
): Promise<Map<string, SuggestionLine[]>> {
  const out = new Map<string, SuggestionLine[]>()
  if (!files.length) return out
  const reader = relayQuery(context)
  const stored = ((await reader([{ kinds: [KIND_SUGGESTION], '#O': files.map((f) => f.id), limit: MAX_SUGGESTIONS }] as never)) as SignedEvent[]).filter(
    (e) => e.kind === KIND_SUGGESTION,
  )
  if (!stored.length) return out
  const ids = stored.map((e) => e.id)
  // What answers them: the changes that name one (`e`, marked accepts or declines) and the statements about one.
  const answers = (await reader([{ kinds: [KIND_CHANGE, KIND_ASSERTION], '#e': ids }] as never)) as SignedEvent[]
  const events = [...stored, ...answers]
  const profiles = await profilesOf(reader, events.map((e) => e.pubkey))
  const name = (key: string) => profiles.get(key)?.name ?? `${key.slice(0, 8)}…`
  const mayAnswer = (key: string) => profiles.get(key)?.bot !== true
  const titles = new Map<string, string | undefined>()
  for (const file of files) {
    const read = suggestionsFor({ id: file.id, team: file.team }, { events, heads: file.heads, ...(file.first ? { first: file.first } : {}), mayAnswer })
    for (const { suggestion } of read) {
      const place = todoPlaceOf(suggestion.answer)
      if (place?.to === 'issue' && !titles.has(place.project)) titles.set(place.project, await projectTitle(place.project))
    }
    const lines = read.map(
      ({ suggestion, state }): SuggestionLine => {
        const place = todoPlaceOf(suggestion.answer)
        const suggests =
          place?.to === 'issue'
            ? `Add to ${titles.get(place.project) ?? 'a project this read cannot name'}`
            : place?.to === 'new-project'
              ? `Start a new project, ${place.title}`
              : place?.to === 'keep'
                ? 'Later'
                : place?.to === 'turn-down'
                  ? 'Not doing'
                  : 'a change this version cannot name'
        const reads =
          state.state === 'accepted'
            ? `accepted by ${name(state.by)}, ${day(state.at)}`
            : state.state === 'declined'
              ? `turned down by ${name(state.by)}, ${day(state.at)}`
              : state.state === 'lapsed'
                ? 'no longer offered: it was answered another way, or changed since'
                : 'waiting'
        return { suggests, reason: suggestion.reason, by: name(suggestion.by), state: reads, at: new Date(suggestion.at).toISOString(), id: suggestion.id }
      },
    )
    if (lines.length) out.set(file.id, lines)
  }
  return out
}
