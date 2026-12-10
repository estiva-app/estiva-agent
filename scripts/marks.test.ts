/**
 * `file blocks` / `file mark` (HIGH-5): the passage a run writes for the words it quotes, how a second run finds a
 * passage already marked, which highlights count as already on the page, and whom a mark names. Offline.
 */
import { schnorr } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import type { SignedEvent } from '@estiva-app/protocol'
import { blocksOfDocument, foldMarked, passageOf, samePassage, tellOf } from '../lib/agent/apps/marks'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}
function throws(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return (error as Error).message
  }
  return undefined
}

const PIN = 'c'.repeat(64)
const para = (id: string, text: string) => ({ type: 'paragraph', id, content: [{ type: 'text', text }] })
const DOC = {
  type: 'doc',
  content: [
    para('h1', 'Summary'),
    { type: 'bulletList', id: 'l1', content: [{ type: 'listItem', id: 'i1', content: [para('s1', 'Decided to ship on Friday, without export.')] }] },
    para('t1', 'Me: So we ship on Friday. And we ship on Friday, I mean it, without the export.'),
    para('t2', 'Them: Okay.'),
    para('t3', 'Me: The export could leak private notes.'),
  ],
} as never

const ids = blocksOfDocument(DOC).map((b) => b.id)
check('a list item’s words are a block of their own, by its id, in page order', ids.join(',') === 'h1,s1,t1,t2,t3', ids.join(','))

const one = passageOf(DOC, PIN, { blocks: ['t3'], words: 'leak private notes' })
check('words inside one block make a passage quoting exactly them, pinned to the save', JSON.stringify(one) === JSON.stringify({ blocks: ['t3'], pin: PIN, quote: { start: 'leak private notes' } }), JSON.stringify(one))

const whole = passageOf(DOC, PIN, { blocks: ['t2'] })
check('a passage with no words is the whole block, with no quote', !('quote' in whole) && 'blocks' in whole && whole.blocks.join() === 't2', JSON.stringify(whole))

const repeated = passageOf(DOC, PIN, { blocks: ['t1'], words: 'we ship on Friday' }) as { quote?: { prefix?: string } }
check('words that repeat in their block carry what comes before them, so the first one is meant', repeated.quote?.prefix === 'Me: So ', JSON.stringify(repeated))

const across = passageOf(DOC, PIN, { blocks: ['t1', 't2', 't3'], words: 'without the export.', end: 'The export could' }) as { blocks: string[]; quote?: { start: string; end?: string } }
// As a selection does (§13.6): the last block's words run from its start to where the passage ends.
check('words across blocks quote where they start and the last block up to where they end', across.blocks.join() === 't1,t2,t3' && across.quote?.start === 'without the export.' && across.quote?.end === 'Me: The export could', JSON.stringify(across))

check('words not in the block word for word are refused, never guessed', /word for word/.test(throws(() => passageOf(DOC, PIN, { blocks: ['t3'], words: 'leak the private notes' })) ?? ''))
check('a block the saved page does not hold is refused', /not in the page/.test(throws(() => passageOf(DOC, PIN, { blocks: ['zz'] })) ?? ''))

// A second run
const text = new Map(blocksOfDocument(DOC).map((b) => [b.id, b.text]))
const again = passageOf(DOC, PIN, { blocks: ['t3'], words: 'The export could leak private notes' })
check('the same words marked again, quoted a little wider, are the same passage', samePassage(one, again, text))
const other = passageOf(DOC, PIN, { blocks: ['t1'], words: 'without the export' })
check('another sentence of a different block is not', !samePassage(one, other, text))
const sameBlockOther = passageOf(DOC, PIN, { blocks: ['t1'], words: 'So we ship on Friday' })
check('another sentence of the same long turn is not', !samePassage(other, sameBlockOther, text))
check('a whole block marked holds every sentence of it', samePassage(whole, passageOf(DOC, PIN, { blocks: ['t2'], words: 'Okay' }), text))

// The page's highlights as the run reads them
const AUTHOR = 'b'.repeat(64)
const root = (d: string, sources: unknown[]): SignedEvent =>
  ({ id: d.padEnd(64, '0'), pubkey: AUTHOR, kind: 30852, created_at: 1, content: '', sig: '', tags: [['d', d], ['k', 'osnova.highlight'], ['h', 'x'], ['set', 'title', `t-${d}`], ['set', 'word', 'concern'], ['o', 'page'], ['set', 'sources', JSON.stringify(sources)]] }) as SignedEvent
const change = (d: string, field: string, value: string, ts: number): SignedEvent =>
  ({ id: `${d}${field}${ts}`.padEnd(64, '0'), pubkey: AUTHOR, kind: 1851, created_at: Math.floor(ts / 1000), content: '', sig: '', tags: [['a', `30852:${AUTHOR}:${d}`], ['field', field], ['value', value], ['ts', String(ts)]] }) as SignedEvent
const p1 = [{ part: ['t3'], pin: PIN, quote: { start: 'leak private notes' } }]
const marked = foldMarked(
  [root('kept', p1), root('gone', p1), root('back', p1), root('grown', p1)],
  [
    change('gone', 'deleted', 'true', 2000),
    change('back', 'deleted', 'true', 2000),
    change('back', 'deleted', 'false', 3000),
    change('grown', 'sources', JSON.stringify([...p1, { part: ['t1'], pin: PIN }]), 2000),
  ],
)
const names = marked.map((h) => h.address.split(':')[2]).join(',')
check('a deleted highlight is not on the page, so its passage may be marked again; a restored one is', names === 'kept,back,grown', names)
check('a highlight’s passages are its sources as they stand now, a passage added later included', marked.find((h) => h.address.endsWith(':grown'))?.passages.length === 2)

// Whom a mark names
const ME = 'a'.repeat(64)
const MIKY = 'm'.repeat(64).replace(/m/g, 'e')
const KATERINA = 'f'.repeat(64)
check('a page someone else made: the mark names them', tellOf(KATERINA, undefined, ME, MIKY) === KATERINA)
check('a page the person this agent works for made: nobody (a run you started tells you nothing)', tellOf(MIKY, undefined, ME, MIKY) === undefined)
check('a page this agent made: nobody', tellOf(ME, undefined, ME, MIKY) === undefined)

// A page another agent made: its profile names its person (NIP-OA, signed by that person), and the mark names them.
const agentOf = (ownerSecret: Uint8Array): { pubkey: string; profile: SignedEvent } => {
  const agentSecret = schnorr.utils.randomPrivateKey()
  const pubkey = bytesToHex(schnorr.getPublicKey(agentSecret))
  const owner = bytesToHex(schnorr.getPublicKey(ownerSecret))
  const sig = bytesToHex(schnorr.sign(sha256(utf8ToBytes(`nostr:agent-auth:${pubkey}:`)), ownerSecret))
  return { pubkey, profile: { id: '0'.repeat(64), pubkey, kind: 0, created_at: 1, sig: '', content: JSON.stringify({ name: 'Claude', bot: true }), tags: [['auth', owner, '', sig]] } as SignedEvent }
}
const katerinaSecret = schnorr.utils.randomPrivateKey()
const katerina = bytesToHex(schnorr.getPublicKey(katerinaSecret))
const herAgent = agentOf(katerinaSecret)
check('a page another person’s agent made: the mark names that person, not the agent', tellOf(herAgent.pubkey, herAgent.profile, ME, MIKY) === katerina)
const mikySecret = schnorr.utils.randomPrivateKey()
const mikysOtherAgent = agentOf(mikySecret)
check('a page another agent of the person this agent works for made: nobody', tellOf(mikysOtherAgent.pubkey, mikysOtherAgent.profile, ME, bytesToHex(schnorr.getPublicKey(mikySecret))) === undefined)

if (failures) {
  console.log(`${failures} mark check(s) failed`)
  process.exit(1)
}
console.log('All mark checks passed.')
