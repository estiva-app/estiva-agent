/**
 * `file act` (ANE-3): what can be changed on a file of any app, and one such
 * change — read off the file's own manifest, so an app the workspace added
 * after this release works with nothing added here.
 *
 * It refuses what a card would refuse (SPEC §13.6.2), by the rule Peek's
 * `cardActionAsViewer` applies: the file's words, its archive, its delete and
 * its parent, an archived file, and a value of a kind the library does not
 * know. A change is the `kind:1851` a card's pick writes, checked tag by tag,
 * with why the agent made it as its note.
 *
 * A signal's Status and Decided by are answered only on the word of the person
 * this agent works for (Miky, 27 Dec 2026), as `ship convert` is.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/claude-learns-each-app-from-its-manifest.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-card-changes-what-a-files-app-shares.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/an-agents-change-says-why-in-its-note.md
 */
import { KIND_CHANGE } from '@estiva-app/conversation'
import { actionAppliesTo, createProjectionCache, HIGHLIGHT_TYPE, resolveForeignObject, type ForeignObject, type ProjectionCache, type ResolvedAction } from '@estiva-app/interop'
import { addrToNaddr, FILE_KINDS } from '@estiva-app/protocol'
import { actOnFile, archivedRefusal, pointerOf, published, relayQuery } from '../act-on-file'
import { BadRequest, flagValue, type AgentCommand, type AgentContext } from '../cli'
import { fileLinkOf } from '../links'
import { askedToMention, serviceKeys } from '../mentions'
import { profilesOf } from '../profiles'
import { changeShape, fileArg } from './file'

const NOTHING = 'Nothing was published.'

/** The fields a card never writes, and what does (Peek's `NOT_ON_A_CARD`, plus a delete). */
const ELSEWHERE: Record<string, string> = {
  title: "its title is changed in the file's own app, or with `ship edit-issue`, `ship edit-project` or `peek edit-topic` for theirs",
  summary: 'its summary is changed with `file summarize`',
  description: 'its text is changed with `file describe`',
  archived: 'it is archived with `file archive`',
  deleted: "it is deleted in the file's own app",
}

/** Why this action is not one a card offers, or undefined when it is. */
function notOffered(file: ForeignObject, action: ResolvedAction): string | undefined {
  if (action.id === 'comment') return 'a comment is written with `file comment`'
  if (!action.field || action.control === 'form' || action.control === 'confirm') return 'it makes or deletes a file, which this command does not do'
  if (Object.hasOwn(ELSEWHERE, action.field)) return ELSEWHERE[action.field]
  if (action.field === file.parentField) return "a move is made in the file's own app"
  return undefined
}

/** An app's own words on one line, cut: they are data another app published (docs/untrusted-content.md). */
const line = (text: string | undefined, max = 160) => {
  const one = text?.replace(/\s+/g, ' ').trim()
  return one && one.length > max ? `${one.slice(0, max - 1)}…` : one || undefined
}

const choicesOf = (action: ResolvedAction) => (action.options ?? []).map((option) => ({ value: option.value, label: line(option.label, 60) }))

/** A value in the app's own words: a choice's label, "In Progress" for `in_progress`; else the value. */
const worded = (action: ResolvedAction, value: string | undefined) =>
  line((value && action.control === 'select' && action.options?.find((option) => option.value === value)?.label) || value)

/** The option a value names, by its value first and else by its label; two of one label name none. */
function choiceOf(action: ResolvedAction, asked: string) {
  const options = action.options ?? []
  const exact = options.find((option) => option.value === asked)
  if (exact) return exact
  const byLabel = options.filter((option) => option.label.trim().toLowerCase() === asked.trim().toLowerCase())
  return byLabel.length === 1 ? byLabel[0] : undefined
}

/** The person whose word a signal is answered on: the one this agent works for, and nobody else. */
async function answeredBy(context: AgentContext, byFlag: string | undefined): Promise<string> {
  if (!byFlag) {
    throw new BadRequest(`A signal is answered only when the person you work for says so in this conversation: pass --by naming them. A call of your own stays Proposed. ${NOTHING}`)
  }
  const [by, ...more] = await askedToMention(context, byFlag)
  if (!by || more.length) throw new BadRequest(`--by names one person. ${NOTHING}`)
  const owner = context.owner?.()
  if (!owner) throw new BadRequest(`--by needs to know whom this agent works for, and Estiva ID sent no owner with its token. ${NOTHING}`)
  if (by !== owner) throw new BadRequest(`--by takes only the person you work for (${owner.slice(0, 8)}…), who said so in this session. ${NOTHING}`)
  return by
}

/** One workspace member, never an app's or the server's own key, as no app's people picker offers one. */
async function personOf(context: AgentContext, asked: string): Promise<string> {
  const [person, ...more] = await askedToMention(context, asked)
  if (!person || more.length) throw new BadRequest(`--value names one person here. ${NOTHING}`)
  if ((await serviceKeys(context)).has(person)) throw new BadRequest(`${line(asked, 80)} is a service's key, not a person's. ${NOTHING}`)
  return person
}

/** A file read as a card reads it, its parents' archive included, or a refusal. */
async function readCard(context: AgentContext, address: string, cache: ProjectionCache): Promise<ForeignObject> {
  const file = await resolveForeignObject(addrToNaddr(address), relayQuery(context), async () => ({}), undefined, cache, { archivedWith: true })
  if (!file || file.unreachable) throw new BadRequest(`Nothing readable at ${address}: no such file, or one in a team this key cannot read. ${NOTHING}`)
  return file
}

export const actCommand: AgentCommand = {
  name: 'act',
  signs: [KIND_CHANGE],
  summary: 'what can be changed on any file, whichever app it is from; with --action, change it',
  usage:
    'act <kind:pubkey:d | app link> [--action <id> --value <choice|person|text> --note <why>] ' +
    '[--by <key|npub|handle> (a signal only: the person you work for, who said so)]',
  async run(context, args) {
    const address = await fileArg(context, args, 'act')
    const actionId = flagValue(args, 'action')
    const asked = flagValue(args, 'value')
    const note = flagValue(args, 'note')?.trim()
    const byFlag = flagValue(args, 'by')
    if (actionId === undefined && (asked !== undefined || note !== undefined || byFlag !== undefined)) {
      throw new BadRequest(`--value, --note and --by go with --action. Run act with the file alone to list its actions. ${NOTHING}`)
    }
    if (!FILE_KINDS.includes(pointerOf(address).kind)) throw new BadRequest(`That address is not a file's; act changes files only. ${NOTHING}`)

    const cache = createProjectionCache()
    const file = await readCard(context, address, cache)
    const title = file.slots.title?.value ?? address
    const url = await fileLinkOf(context, address, file.slots.title?.value, file.openUrl, file)
    const signal = file.namedType === HIGHLIGHT_TYPE
    const closed = file.deleted
      ? 'It is deleted.'
      : file.unclaimed
        ? 'No app here opens this file. It can be read and commented on, not changed.'
        : await archivedRefusal(context, address, file.archived, cache)
    const offered = file.actions.filter((action) => !notOffered(file, action))
    // Nothing to list is said with why, so the person hears where it is done instead.
    const empty = offered.length > 0 ? undefined : signal && file.noun === 'to-do' ? 'A To-do is answered in Ship, not here.' : 'Its app shares nothing on it that can be changed here.'
    const shownOnly = (file.shownOnly ?? []).map((field) => ({
      label: line(field.label, 60),
      current: line(field.current),
      why: field.reason === 'choices' ? 'its choices are not in what its app published' : 'a kind of value this version does not know',
    }))

    if (actionId === undefined) {
      const people = await profilesOf(
        relayQuery(context),
        offered.filter((action) => action.control === 'pubkey').map((action) => action.current || undefined),
      )
      return {
        file: title,
        type: file.noun,
        address,
        url,
        ...(closed || empty ? { note: closed ?? empty } : {}),
        actions: closed
          ? []
          : offered.map((action) => ({
              action: action.id,
              label: line(action.label, 60),
              does: line(action.description, 400),
              takes: action.control === 'select' ? 'a choice' : action.control === 'pubkey' ? 'a person: key, npub or handle; empty clears it' : 'text',
              current: action.control === 'pubkey' ? (people.get(action.current ?? '')?.name ?? (action.current || undefined)) : worded(action, action.current),
              ...(action.control === 'select' ? { choices: choicesOf(action) } : {}),
              ...(signal ? { needs: '--by: only the person you work for answers a signal, in this conversation' } : {}),
            })),
        ...(shownOnly.length ? { shownOnly } : {}),
      }
    }

    if (closed) throw new BadRequest(`${title} cannot be changed. ${closed} ${NOTHING}`)
    const action = file.actions.find((one) => one.id === actionId)
    if (!action) {
      const known = offered.map((one) => one.id).join(', ')
      const unknown = shownOnly.length ? ` Shown but not changed here: ${shownOnly.map((one) => `${one.label} (${one.why})`).join('; ')}.` : ''
      throw new BadRequest(`${title} has no action "${actionId}". ${known ? `It has: ${known}.` : empty}${unknown} ${NOTHING}`)
    }
    const elsewhere = notOffered(file, action)
    if (elsewhere) throw new BadRequest(`act does not do "${actionId}": ${elsewhere}. ${NOTHING}`)
    if (asked === undefined) throw new BadRequest(`act needs --value. ${NOTHING}`)
    if (!note) {
      throw new BadRequest(`act needs --note: ${signal ? 'where the person you work for said so, such as "in a Claude session, <date>"' : 'why, in words a person can check, such as "Miky asked for it in the session"'}. ${NOTHING}`)
    }
    // Their word in this session, never a comment: nothing here reads who signed one (`ship convert`'s rule).
    if (signal && /https?:\/\/|nostr:/i.test(note)) {
      throw new BadRequest(`--note on a signal is where the person you work for said so in this session, not a link: a comment cannot stand for their word. ${NOTHING}`)
    }
    if (!signal && byFlag !== undefined) throw new BadRequest(`--by is for a signal; say who asked in --note. ${NOTHING}`)
    const by = signal ? await answeredBy(context, byFlag) : undefined
    const field = action.field!

    // Superseded names what replaced it, and leaving it clears that in the same change: Ship's to write.
    if (signal && field === 'status' && action.current === 'superseded') {
      throw new BadRequest(`${title} was replaced by another entry; it is brought back in Ship. ${NOTHING}`)
    }

    let value = asked
    let choice: ReturnType<typeof choiceOf>
    if (action.control === 'select') {
      choice = choiceOf(action, asked)
      if (!choice) {
        const takes = choicesOf(action).map((one) => (one.label && one.label !== one.value ? `${one.value || 'empty'} (${one.label})` : one.value || 'empty'))
        throw new BadRequest(`"${line(asked, 60) ?? ''}" is not a choice of ${line(action.label, 60)}. It takes: ${takes.join(', ')}. ${NOTHING}`)
      }
      value = choice.value
    } else if (action.control === 'pubkey') {
      value = asked.trim() ? await personOf(context, asked) : ''
    }

    if ((action.current ?? '') === value) return { unchanged: { file: title, address, url }, note: `${line(action.label, 60)} is that already. ${NOTHING}` }

    const person = action.control === 'pubkey'
    const names = await profilesOf(relayQuery(context), [by, ...(person ? [value || undefined, action.current || undefined] : [])])
    const name = (key: string) => names.get(key)?.name ?? `${key.slice(0, 8)}…`
    const why = by ? `${name(by)} said so: ${note}` : note
    const write = async (one: { id: string; field: string; person: boolean; label: string; stage?: string }, to: string) =>
      published(
        await actOnFile(
          context,
          { address, title },
          // The action that was read: a manifest that changed since, giving the id to another field, is refused.
          (manifest, target) => {
            const found = manifest.actions?.find((declared) => declared.id === one.id)
            return found && found.emits?.field === one.field && actionAppliesTo(found, target) ? one.id : undefined
          },
          to,
          KIND_CHANGE,
          undefined,
          // A person's change places them too (`p`, SPEC §11.8), and a chosen option says its stage (§6.2), as a card's does.
          changeShape(address, one.field, to, one.person && to ? { p: to } : {}, one.stage),
          undefined,
          [],
          why,
          one.field,
        ),
        `${line(one.label, 60)} on ${title}`,
      )

    /*
      A Decision Claude proposed names Claude as who decided it. Accepted on a person's word, it is theirs, so they are
      named first: a reader counts an entry Claude accepted as settled only when a person decided it. Another person
      already named stays.
    */
    const decider = by && field === 'status' && value === 'accepted' ? file.actions.find((one) => one.field === 'decider') : undefined
    const nowDecides = by && decider && (!decider.current || decider.current === context.signer.pubkey) ? decider : undefined
    if (nowDecides) await write({ id: nowDecides.id, field: 'decider', person: true, label: nowDecides.label }, by!)
    try {
      await write({ id: action.id, field, person, label: action.label, ...(choice?.stage ? { stage: choice.stage } : {}) }, value)
    } catch (error) {
      if (!nowDecides) throw error
      // Half done is said: the person is named on it, and it is not accepted.
      const said = error instanceof Error ? error.message.replace(` ${NOTHING}`, '') : String(error)
      const whole = `${said} Before that, ${line(nowDecides.label, 60)} was changed to ${name(by!)}, and that stands; ${title} is not accepted.`
      throw error instanceof BadRequest ? new BadRequest(whole) : new Error(whole)
    }

    const shown = (raw: string | undefined) =>
      !raw ? '' : person ? name(raw) : worded(action, raw)
    return {
      changed: { file: title, address, url },
      field: line(action.label, 60),
      from: shown(action.current),
      to: shown(value),
      ...(nowDecides ? { decidedBy: name(by!) } : {}),
      why,
    }
  },
}
