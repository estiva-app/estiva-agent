/**
 * The people a message mentions, as the person steering the agent named them
 * (8e8d4b68). A mention is SPEC §13.1's: `nostr:npub…` in the body, and a `p`
 * per person — the `p` is interop's, earned from the body (interop 0.53), so
 * this only has to put the right key in the text.
 *
 * **A name is never a display name.** Display names are self-set
 * (docs/untrusted-content.md), so mentioning by one would let somebody choose
 * whose questions reach them by renaming themselves — the reason `assign`
 * refuses names. A handle is different: `miky` is NIP-05, answered by the
 * workspace's own domain (`/.well-known/nostr.json`), which Estiva ID issues
 * and nobody sets for themselves. So a mention is a hex key, an npub, or a
 * handle on the workspace's domain, and each must be a relay member.
 *
 * Generic rather than per-app: a person is the protocol's, not Ship's or
 * Peek's, and `peek say --mention` will want the same answer.
 */
import { BLOCK_DOCUMENT_FORMAT, decodeNpub, encodeNpub, parseProfile, RELAY_BUSY_MESSAGE, type SignedEvent, type UnsignedEvent } from '@estiva-app/protocol'
import {
  MAX_MENTIONED_PEOPLE,
  mentionAddsFor,
  mentionTagsFor,
  newlyNamedPeople,
  peopleNamedInText,
  personOfFrom,
  type FileText,
  type PersonOf,
} from '@estiva-app/conversation'
import { BadRequest, type AgentContext } from './cli'

/**
 * Every relay member's key, from the relay's own member list (NIP-43
 * `kind:13534`, one `["member", <pubkey>, <role>]` per member). Only the relay
 * can publish that kind (buzz `is_relay_only_kind`), so the newest one is the
 * roster. Empty when the relay publishes none.
 */
export async function relayMembers(context: AgentContext): Promise<string[]> {
  const [list] = await context.relay.queryAll([{ kinds: [KIND_RELAY_MEMBERS], limit: 1 }] as never)
  return list ? list.tags.filter((tag) => tag[0] === 'member' && tag[1]).map((tag) => tag[1]) : []
}
const KIND_RELAY_MEMBERS = 13534

/**
 * The keys the workspace's list marks a service: an app's or the server's own, never a person to pick (TEA-7).
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-service-key-is-let-in-but-is-not-in-the-company.md
 */
export async function serviceKeys(context: AgentContext): Promise<Set<string>> {
  const [list] = await context.relay.queryAll([{ kinds: [KIND_RELAY_MEMBERS], limit: 1 }] as never)
  return new Set(list ? list.tags.filter((tag) => tag[0] === 'member' && tag[1] && tag[3] === 'service').map((tag) => tag[1]) : [])
}

const HEX_KEY = /^[0-9a-f]{64}$/i
/** NIP-05's local part: `a-z0-9-_.`, case-insensitive. */
const HANDLE = /^[a-z0-9._-]+$/i

/** A NIP-05 answer for one name on one domain: the key, or undefined when it names nobody. */
export type HandleLookup = (domain: string, name: string) => Promise<string | undefined>

export const nip05Lookup: HandleLookup = async (domain, name) => {
  // NIP-05 is https on the bare domain; a relay URL's port (a local relay) is not the domain's.
  const response = await fetch(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`${domain} answered ${response.status} for the handle "${name}".`)
  const body = (await response.json()) as { names?: Record<string, unknown> }
  const key = body.names?.[name]
  return typeof key === 'string' && HEX_KEY.test(key) ? key.toLowerCase() : undefined
}

/**
 * Each person a `--mention` value names, as a key, once each, in the order named.
 * The value is one or more of them, comma-separated. Refused whole — nothing is
 * published — when any one does not resolve to a relay member.
 */
export async function mentionedKeys(
  value: string,
  workspace: {
    relayUrl: string
    members: () => Promise<string[]>
    lookup?: HandleLookup
    /** Whom keys stand for: given, a person's agent counts as its person, who must be a member (a description's mention). */
    personOf?: (keys: string[]) => Promise<PersonOf>
  },
): Promise<string[]> {
  const names = value
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  if (names.length === 0) throw new BadRequest('--mention needs a key, an npub, or a handle.')

  const domain = new URL(workspace.relayUrl).hostname
  const lookup = workspace.lookup ?? nip05Lookup
  // Each key with the name it was asked by, for a refusal that quotes it.
  const keys = new Map<string, string>()
  for (const name of names) {
    const key = await keyOf(name, domain, lookup)
    if (!keys.has(key)) keys.set(key, name)
  }

  // An empty roster is a relay that publishes none, not a workspace of nobody:
  // the keys stand as named, as `assign` takes them.
  const members = await workspace.members()
  const outside = [...keys.keys()].filter((key) => members.length > 0 && !members.includes(key))
  // No agent is on the workspace's list (CLAU-4): a person's agent named in a description is its person, a member,
  // whom the save adds in its place (record naming-a-persons-agent-places-its-person). An agent nobody owns stays out.
  const personOf = outside.length && workspace.personOf ? await workspace.personOf(outside) : null
  const outsider = [...keys].find(([key]) => outside.includes(key) && !members.includes(personOf?.(key) ?? ''))
  if (outsider) throw new BadRequest(`${outsider[1]} is not a member of this workspace. Nothing was published.`)
  return [...keys.keys()]
}

async function keyOf(name: string, domain: string, lookup: HandleLookup): Promise<string> {
  if (HEX_KEY.test(name)) return name.toLowerCase()
  if (/^(nostr:)?npub1/i.test(name)) {
    try {
      return decodeNpub(name.replace(/^nostr:/i, ''))
    } catch {
      throw new BadRequest(`${name} is not a valid npub.`)
    }
  }
  const [local, at] = name.toLowerCase().split('@') as [string, string | undefined]
  if (at !== undefined && at !== domain) {
    throw new BadRequest(`A handle is looked up only on this workspace's domain, ${domain}; ${name} is not on it. Pass the key instead.`)
  }
  if (!HANDLE.test(local)) {
    throw new BadRequest(`${name} is not a key, an npub, or a handle. A display name is never matched, because anyone can set one.`)
  }
  const key = await lookup(domain, local)
  if (!key) throw new BadRequest(`No one has the handle ${local}@${domain}. Nothing was published.`)
  return key
}

/**
 * The body with each person mentioned in it: as it was when it already names
 * them by `nostr:npub…`, otherwise opening with the mention — the "@Miky …"
 * a person types first.
 *
 * **Every person the body names must be among `keys`.** Interop tags each
 * `nostr:npub…` in a comment's body, so one the agent copied out of workspace
 * text would notify somebody nobody asked it to — and skip the roster check
 * above (docs/untrusted-content.md). Refused, so nothing is published.
 */
export function withMentions(body: string, keys: readonly string[]): string {
  const named = new Set(mentionTagsFor(body).map((tag) => tag[1]))
  const unasked = [...named].find((key) => !keys.includes(key))
  if (unasked) {
    throw new BadRequest(`The body mentions nostr:${encodeNpub(unasked)}, whom --mention does not name. Add them to --mention, or take the mention out. Nothing was published.`)
  }
  const missing = keys.filter((key) => !named.has(key)).map((key) => `nostr:${encodeNpub(key)}`)
  if (missing.length === 0) return body
  // A body that opens with block markup keeps it: the mentions get a line of their own.
  return `${missing.join(' ')}${/^(#|>|[-*+] |\d+\. |```)/.test(body) ? '\n\n' : ' '}${body}`
}

/** One version of a file's text as `mentionAddsFor` reads it: a block document, or marker text. */
export const fileText = (content: string, format: string | undefined): FileText =>
  format === 'blocks' || format === BLOCK_DOCUMENT_FORMAT ? { content, format: BLOCK_DOCUMENT_FORMAT } : { content }

/**
 * The Adds a save of a file's text writes beside itself (SPEC §11.8, WBD-9):
 * one for each person `saved` names by `nostr:npub…` and `editedFrom` did not,
 * built by conversation's `mentionAddsFor` as Leaf's, Ship's and Peek's saves
 * build them. The save itself carries no `p`, and a save that still names the
 * same people writes none, so somebody who left stays out.
 *
 * **Every person named anew must be among `asked`** (`--mention`), and every
 * one asked must be named, for the reason {@link withMentions} gives: an npub
 * copied out of somebody else's text would add a person nobody asked to reach.
 * Refused, so nothing is published.
 *
 * **A person's agent named is its person** (`personOf`, from {@link personOfNamed}):
 * the Add names the agent's owner, never the agent, which the relay refuses on
 * a file; an agent nobody owns adds nobody. `--mention` still names the keys
 * the text names, the agent's included, and the answer says whom it stood for.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-mention-in-a-files-text-adds-the-person-with-no-unread.md
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/naming-a-persons-agent-places-its-person.md
 */
export function mentionAdds(
  writer: string,
  args: { file: string; folder: string; saved: FileText; editedFrom: FileText | null; asked: readonly string[]; personOf?: PersonOf },
): MentionPlan {
  const personOf = args.personOf ?? ((key: string) => key)
  const named = peopleNamedInText(args.saved)
  // The keys named anew, as written: what --mention is checked against.
  const anew = newlyNamedPeople(args.saved, args.editedFrom).filter((person) => person !== writer)
  const unasked = anew.find((person) => !args.asked.includes(person))
  if (unasked) {
    throw new BadRequest(
      // What is wrong, never how to get past it: the same caller writes the text and --mention (docs/untrusted-content.md).
      `The text names nostr:${encodeNpub(unasked)} anew, and --mention does not. A mention in a file's text adds the person to the file; only somebody the person you are working with asked to add belongs in --mention. Nothing was published.`,
    )
  }
  const absent = args.asked.find((person) => !named.has(person))
  if (absent) {
    throw new BadRequest(`--mention names nostr:${encodeNpub(absent)}, whom the text does not mention. Nothing was published.`)
  }
  // The helper adds at most this many; past it some would be named and never added, with nothing said.
  const people = newlyNamedPeople(args.saved, args.editedFrom, personOf).filter((person) => person !== writer)
  if (people.length > MAX_MENTIONED_PEOPLE) {
    throw new BadRequest(`The text mentions ${people.length} people it did not before; one save adds at most ${MAX_MENTIONED_PEOPLE}. Nothing was published.`)
  }
  const adds = mentionAddsFor(writer, Date.now(), { file: args.file, folder: args.folder, saved: args.saved, editedFrom: args.editedFrom, personOf })
  const added = new Set(adds.map((add) => add.tags.find((tag) => tag[0] === 'p')?.[1]))
  const npub = (key: string) => `nostr:${encodeNpub(key)}`
  const agents = args.asked.filter((key) => anew.includes(key) && personOf(key) !== key)
  return {
    adds,
    // Asked, but already named by this text before (themselves or through their agent): nobody is added for them, so a person who left stays out. Said back, so the agent does not report them as told.
    already: args.asked.filter((key) => personOf(key) === key && !added.has(key) && key !== writer).map(npub),
    // An agent named anew: said back with whom it stood for, so nobody reads the agent as added.
    agents: agents.map((agent) => {
      const person = personOf(agent)
      if (!person) return `${npub(agent)} is an agent nobody owns: nobody was added for it.`
      if (added.has(person)) return `${npub(agent)} is the agent of ${npub(person)}, who was added in its place; an agent is never added to a file.`
      if (person === writer) return `${npub(agent)} is your own agent: nobody was added for it.`
      return `${npub(agent)} is the agent of ${npub(person)}, whom this text already named: nobody was added for it.`
    }),
  }
}

/**
 * Who each key the texts name stands for (record
 * naming-a-persons-agent-places-its-person): an agent its person, by the
 * NIP-OA tag on its profile, which protocol's `parseProfile` verifies; an agent
 * nobody owns, nobody; any other key, its profile unread included, itself. One
 * read of the named keys' `kind:0`; both texts, so a name swapped for its
 * person's agent (or back) adds nobody.
 */
export async function personOfNamed(context: AgentContext, texts: readonly (FileText | null)[]): Promise<PersonOf> {
  return personOfKeys(context, texts.flatMap((text) => (text ? [...peopleNamedInText(text)] : [])))
}

/** {@link personOfNamed} for keys given as they are. */
async function personOfKeys(context: AgentContext, named: readonly string[]): Promise<PersonOf> {
  const keys = [...new Set(named)]
  if (keys.length === 0) return (key) => key
  // Unread, an agent would be added in its person's place and refused after the save landed: nothing is published instead.
  const events = (await context.relay.queryAll([{ kinds: [0], authors: keys }] as never).catch((error: Error) => {
    throw new Error(`Could not read whom the people this text names stand for (${error.message}). Nothing was published; try again in a moment.`)
  })) as SignedEvent[]
  const newest = new Map<string, SignedEvent>()
  for (const event of events) {
    if (!keys.includes(event.pubkey)) continue
    const held = newest.get(event.pubkey)
    if (!held || held.created_at < event.created_at) newest.set(event.pubkey, event)
  }
  return personOfFrom([...newest.values()].map((event) => ({ ...parseProfile(event), pubkey: event.pubkey })))
}

/** {@link mentionAdds} with each named key read for whom it stands ({@link personOfNamed}). */
export async function planMentionAdds(
  context: AgentContext,
  args: { file: string; folder: string; saved: FileText; editedFrom: FileText | null; asked: readonly string[] },
): Promise<MentionPlan> {
  // A save that names nobody anew reads no profile.
  const anew = newlyNamedPeople(args.saved, args.editedFrom)
  const personOf = anew.length ? await personOfNamed(context, [args.saved, args.editedFrom]) : undefined
  return mentionAdds(context.signer.pubkey, { ...args, personOf })
}

/** What a save of a file's text writes beside itself for its mentions ({@link mentionAdds}). */
export interface MentionPlan {
  adds: UnsignedEvent[]
  already: string[]
  agents?: string[]
}
export const NO_MENTIONS: MentionPlan = { adds: [], already: [] }

/**
 * Publishes the Adds {@link mentionAdds} built, as soon as the save they go
 * with has landed, and says who was added — and who was asked for but already
 * named. A refused Add is that person not being told (§11.8, C9), so it fails
 * the command, naming the save that stands. Spread into a write's answer.
 */
export async function publishMentionAdds(
  context: AgentContext,
  plan: MentionPlan,
  saved: string,
): Promise<{ mentioned?: { added: string; eventId: string }[]; notAdded?: string; agents?: string[] }> {
  const out: { added: string; eventId: string }[] = []
  for (const add of plan.adds) {
    const person = add.tags.find((tag) => tag[0] === 'p')?.[1] ?? ''
    const signed = await context.signer.sign(add)
    const result = await context.relay.publish(signed)
    if (!result.ok) {
      const before = `Added before it: ${out.map((entry) => entry.added).join(', ') || 'nobody'}.`
      // A busy relay refused nothing; it is said as busy, and it is not the caller's mistake.
      if (result.reason === RELAY_BUSY_MESSAGE) {
        throw new Error(`${saved} was saved, but adding nostr:${encodeNpub(person)} was not: ${RELAY_BUSY_MESSAGE}. ${before}`)
      }
      throw new BadRequest(
        `${saved} was saved, but the relay refused adding nostr:${encodeNpub(person)}: ${result.reason ?? 'no reason given'}. ${before}`,
      )
    }
    out.push({ added: `nostr:${encodeNpub(person)}`, eventId: result.eventId ?? signed.id })
  }
  return {
    ...(out.length ? { mentioned: out } : {}),
    ...(plan.already.length
      ? { notAdded: `${plan.already.join(', ')}: already mentioned before this save, so nobody was added or told; a person who left stays out.` }
      : {}),
    ...(plan.agents?.length ? { agents: plan.agents } : {}),
  }
}

/** The keys a `--mention` flag names, resolved as `comment --mention` resolves them; none when it is absent. */
export async function askedToMention(context: AgentContext, value: string | undefined): Promise<string[]> {
  return value === undefined ? [] : mentionedKeys(value, { relayUrl: context.relayUrl, members: () => relayMembers(context) })
}

/**
 * {@link askedToMention} for a file's text, whose save adds the person a mention names: a person's agent counts as
 * its person, who must be a member. A message, an assignee or a decider is not this: there the agent stays refused.
 */
export async function askedToMentionInText(context: AgentContext, value: string | undefined): Promise<string[]> {
  return value === undefined
    ? []
    : mentionedKeys(value, { relayUrl: context.relayUrl, members: () => relayMembers(context), personOf: (keys) => personOfKeys(context, keys) })
}
