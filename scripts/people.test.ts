/**
 * Whose agent a key is, in Claude's own commands (NOA-8): `ship people` says of each agent the
 * person it works for, read from the NIP-OA tag that person signed on its profile, and
 * `edit-project --lead me` names that person, never the agent.
 *
 * Offline, over the in-memory relay of the field tests, holding the manifest Ship published.
 * Asserted on the answer `people` prints and on the signed `lead` change that reaches the relay.
 *
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/a-persons-agent-is-with-them-wherever-they-are-and-is-never-a-member-beside-them.md
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SignedEvent } from '@estiva-app/protocol'
import { schnorr } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { QA1, SELF, FOLDER, addressOf, check, doc, fieldChange, finish, mine, relay, run, signed, tag, textChange } from './fields-relay'
import { withAddedApps } from './added-apps'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '..', 'conformance', 'ship-manifest.json'), 'utf8')) as { event: SignedEvent }

const ownerSecret = schnorr.utils.randomPrivateKey()
const MIKY = bytesToHex(schnorr.getPublicKey(ownerSecret))
const LONE_BOT = 'd'.repeat(64)
/** The tag a person signs on their agent's profile (NIP-OA): their key over the agent's. */
const ownedBy = (agent: string) => ['auth', MIKY, '', bytesToHex(schnorr.sign(sha256(utf8ToBytes(`nostr:agent-auth:${agent}:`)), ownerSecret))]

/** A project QA-1 made, which the agent (SELF, Miky's Claude) and an unowned bot have each changed. */
function workspace(owner: string | undefined) {
  const root = signed(QA1, 30850, [['d', 'c0ffee00-0000-4000-8000-000000000002'], ['name', 'Launch plan'], ['buzz-channel', FOLDER]])
  const addr = addressOf(root)
  const text = textChange(QA1, addr, doc(['b1', 'One.']), root.id)
  const status = fieldChange(SELF, addr, 'status', 'planned', root.id)
  const title = fieldChange(LONE_BOT, addr, 'title', 'Launch plan', root.id)
  const profiles = [
    signed(QA1, 0, [], JSON.stringify({ name: 'QA-1' })),
    signed(SELF, 0, [ownedBy(SELF)], JSON.stringify({ name: 'Claude (steered by Miky)', bot: true })),
    signed(LONE_BOT, 0, [], JSON.stringify({ name: 'Relay bot', bot: true })),
    // Miky has touched nothing here: his name is read beside his agent's.
    signed(MIKY, 0, [], JSON.stringify({ name: 'Miky' })),
  ]
  const made = relay(withAddedApps([manifest.event, root, text, status, title, ...profiles]))
  if (owner) Object.assign(made.context, { owner: () => owner })
  return { ...made, addr }
}

// — ship people says whose each agent is —
{
  const { context } = workspace(MIKY)
  const out = await run(context, 'people', [], { named: true })
  const people = (out.ok ? out.answer.people : []) as { pubkey: string; name?: string; agentOf?: unknown }[]
  const claude = people.find((p) => p.pubkey === SELF)
  check('`people` names Miky as the person "Claude (steered by Miky)" works for', JSON.stringify(claude?.agentOf) === JSON.stringify({ pubkey: MIKY, name: 'Miky' }), out.ok ? JSON.stringify(claude) : out.message)
  check('a bot whose profile names no person is nobody\'s agent', people.find((p) => p.pubkey === LONE_BOT)?.agentOf === 'nobody', JSON.stringify(people.find((p) => p.pubkey === LONE_BOT)))
  check('a person is no agent', people.find((p) => p.pubkey === QA1)?.agentOf === undefined, JSON.stringify(people.find((p) => p.pubkey === QA1)))
}

{
  // A tag Miky did not sign names nobody: the owner is the signature's, never a field anyone can write.
  const { context, events } = workspace(MIKY)
  const forged = signed(LONE_BOT, 0, [['auth', MIKY, '', 'f'.repeat(128)]], JSON.stringify({ name: 'Relay bot', bot: true }))
  events.splice(events.findIndex((e) => e.kind === 0 && e.pubkey === LONE_BOT), 1, forged)
  const out = await run(context, 'people', [], {})
  const bot = ((out.ok ? out.answer.people : []) as { pubkey: string; agentOf?: unknown }[]).find((p) => p.pubkey === LONE_BOT)
  check('a NIP-OA tag with a signature Miky never made does not make a bot his agent', bot?.agentOf === 'nobody', JSON.stringify(bot))
}

// — edit-project --lead me names the person the agent works for —
{
  const { context, published, addr } = workspace(MIKY)
  const out = await run(context, 'edit-project', [addr], { lead: 'me' })
  const lead = mine(published).find((e) => tag(e, 'field') === 'lead')
  check('`--lead me` writes Miky, the person this agent works for, as lead, never the agent\'s own key', out.ok && tag(lead, 'value') === MIKY && tag(lead, 'value') !== SELF, out.ok ? String(tag(lead, 'value')) : out.message)
}

{
  const { context, published, addr } = workspace(undefined)
  const out = await run(context, 'edit-project', [addr], { lead: 'me' })
  check('`--lead me` with no owner from Estiva ID is refused, nothing published', !out.ok && /sent no owner/.test(out.message) && mine(published).length === 0, out.ok ? 'written' : out.message)
}

finish('people')
