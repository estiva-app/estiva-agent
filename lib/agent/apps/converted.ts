/**
 * A file that changed type, as `ship show` prints it (SPEC §6.15, ATO-3).
 *
 * A file keeps its id across a convert, and every address it has had names
 * it: a link from before the convert, its old `kind:pubkey:d`, a pasted
 * `naddr`. `show` takes any of them to the file's id and opens the file as it
 * is now. The fold is interop's (`filesOf`, `historyOf`, `readHistory`); here
 * is only how a person reads the result: which type a form is, and the
 * convert as one line of its history.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-file-converts-in-place-keeps-every-form-it-has-had-and-can-be-turned-back.md
 */
import { isFileId, naddrToAddr } from '@estiva-app/protocol'
import { FORM_FIELD, openFile, readHistory, type FileFields, type QueryFn } from '@estiva-app/interop'
import { changeOf, type Change } from './ship-workspace'

const NADDR = /naddr1[02-9ac-hj-np-z]+/
const ADDRESS = /^(\d+):([0-9a-f]{64}):(.+)$/

/**
 * The file id a reference names by an address of any form: `kind:pubkey:d`,
 * an `naddr` (bare, `nostr:` or inside an `/o/` link), or an app link ending
 * in the id. Undefined for anything else (a ref, a short id, a title).
 */
export function fileIdOfReference(reference: string): string | undefined {
  const text = reference.trim()
  if (isFileId(text)) return text
  return ADDRESS.exec(addressOfReference(text) ?? '')?.[3]
}

/**
 * The address a reference names exactly, `kind:pubkey:d` with a file's id as
 * `d`: an address, or an `naddr` (bare, `nostr:` or inside an `/o/` link). An
 * app link is read by the caller through the manifests that declare its host
 * (`addressesOfUrl`), so a link no app of ours declares names nothing.
 */
export function addressOfReference(reference: string): string | undefined {
  const text = reference.trim()
  const naddr = NADDR.exec(text)?.[0]
  let address = text
  if (naddr) {
    try {
      address = naddrToAddr(naddr)
    } catch {
      return undefined
    }
  }
  const d = ADDRESS.exec(address)?.[3]
  return d !== undefined && isFileId(d) ? address : undefined
}

/** The file at `address` (any of its forms), as it is now. */
export async function openByAddress(query: QueryFn, address: string): Promise<FileFields | undefined> {
  const [, kind, pubkey, d] = ADDRESS.exec(address) ?? []
  return d === undefined ? undefined : openFile(query, { kind: Number(kind), pubkey, d }, { text: false })
}

const tagValue = (event: { tags: string[][] }, name: string) => event.tags.find((t) => t[0] === name)?.[1]

/** The kinds a form can be: every file kind but a project's (§6.15). */
const FORM_KINDS = [30840, 30842, 30851, 30852]
const BASE_NAMES: Record<number, string> = { 30840: 'topic', 30842: 'document', 30850: 'project', 30851: 'issue' }
const WORD_NAMES: Record<string, string> = { todo: 'To-do' }

/**
 * How a person names the type of a form: a base type by its kind, a signal by its word.
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/what-every-app-called-a-highlight-is-called-a-signal.md
 */
export function typeNameOf(address: string, file: Pick<FileFields, 'forms' | 'fields'> | undefined): string {
  const kind = Number(address.split(':')[0])
  if (BASE_NAMES[kind]) return BASE_NAMES[kind]
  const form = file?.forms.find((root) => `${root.kind}:${root.pubkey}:${tagValue(root, 'd')}` === address)
  const k = form ? tagValue(form, 'k') : undefined
  if (k !== 'osnova.highlight') return k ?? `kind ${kind}`
  // The word is a field: its newest change, else the first record's seed (§6.1).
  const word = file?.fields.word?.value ?? form?.tags.find((t) => t[0] === 'set' && t[1] === 'word')?.[2]
  return (word && WORD_NAMES[word]) ?? (word ? `signal (${word})` : 'signal')
}

/** The file holding `id`, as it is now, by any of its forms: one read by `#d`, then the file opened. */
export async function openById(query: QueryFn, id: string): Promise<FileFields | undefined> {
  const forms = await query([{ kinds: FORM_KINDS, '#d': [id], limit: FORM_KINDS.length }])
  // Any form names the file; a relay whose open read follows only the current one answers that one (ATO-5).
  for (const form of forms) {
    const file = await openFile(query, { kind: form.kind, pubkey: form.pubkey, d: id }, { text: false })
    if (file) return file
  }
  return undefined
}

/** Every change of the file at `address`, by its id across its forms (`--history`). */
export async function everyChange(query: QueryFn, address: string): Promise<Change[]> {
  const [kind, pubkey, ...d] = address.split(':')
  return (await readHistory(query, { kind: Number(kind), pubkey, d: d.join(':') })).map(changeOf)
}

/** A convert's line, as a person reads it: the type it became, the one it was, and why. */
export function convertLine(change: Change, file: Pick<FileFields, 'forms' | 'fields'> | undefined) {
  return { field: 'type', value: typeNameOf(change.value, file), was: typeNameOf(change.form, file), ...(change.note ? { note: change.note } : {}) }
}

/** Whether a history holds a convert, so the file's forms are worth reading to name them. */
export const hasConvert = (history: readonly Change[]) => history.some((change) => change.field === FORM_FIELD)

/**
 * A file that is neither an issue nor a project now — a To-do turned back —
 * as `show` prints it: its type, its fields (those an issue knows included,
 * kept from when it was one) and its whole history. Its conversation is read
 * where Ship opens it (ATO-4).
 */
export async function showOtherForm(query: QueryFn, file: FileFields, name: (pubkey: string) => string | undefined, linkOf: (address: string, title: string) => Promise<string | undefined>) {
  const history = await everyChange(query, file.address)
  const value = (field: string) => file.fields[field]?.value
  const seeds = Object.fromEntries(file.root.tags.filter((t) => t[0] === 'set' && t[1]).map((t) => [t[1], t[2] ?? '']))
  const title = value('title') ?? seeds.title ?? ''
  const shown = new Set(['title', 'status', 'description', 'form'])
  const named = (value: string) => (/^[0-9a-f]{64}$/.test(value) ? (name(value) ?? value) : value)
  return {
    kind: typeNameOf(file.address, file),
    short: tagValue(file.root, 'd')?.slice(0, 8),
    addr: file.address,
    url: await linkOf(file.address, title),
    title,
    status: value('status') ?? seeds.status ?? '',
    author: name(file.forms[0]?.pubkey ?? file.root.pubkey),
    fields: Object.fromEntries(
      Object.entries(file.fields)
        .filter(([field]) => !shown.has(field))
        .map(([field, current]) => [field, named(current.value)]),
    ),
    history: history.map((change) => ({
      ...(change.field === FORM_FIELD
        ? convertLine(change, file)
        : { field: change.field, value: change.field === 'description' ? `${change.value.length} characters` : named(change.value) }),
      by: name(change.author) ?? change.author,
      at: new Date(change.ts ?? change.createdAt * 1000).toISOString(),
    })),
  }
}
