/**
 * HIGH-6: Ship's finder skips what a project already answered about a signal — suggested and waiting, declined,
 * added (accepted), or on its list — and never offers a signal to a closed or archived project.
 */
import assert from 'node:assert/strict'
import { buildDecline, buildSuggestion, listAnswer, suggestionOf } from '@estiva-app/interop'
import type { SignedEvent } from '@estiva-app/protocol'
import { answeredBy, openProjects } from '../lib/agent/apps/finder'

const CLAUDE = 'c'.repeat(64)
const MIKY = 'a'.repeat(64)
const TEAM = '7b32200c-e4c0-4216-b79a-8490fc05e0bd'
const P = '4d01d41c-7f1e-4c55-8a0b-1b2c3d4e5f60'
const project = { id: P, contentFolder: TEAM }
const file = { address: `30850:${MIKY}:${P}`, id: P, type: 'osnova.project', team: TEAM }
let n = 0
const signed = (e: object) => ({ ...e, id: String(++n).padStart(64, '0'), sig: 'f'.repeat(128) }) as SignedEvent
const offer = (d: string, at: number) => signed(buildSuggestion({ pubkey: CLAUDE, file, answer: listAnswer(d), reason: 'A decision', createdAtMs: at }) as object)
const entry = (d: string, value: string, at: number) =>
  signed({ pubkey: MIKY, kind: 1851, created_at: at, content: '', tags: [['a', file.address], ['O', P], ['h', TEAM], ['field', `lists:${d}`], ['value', value], ['o', d]] })

const s1 = offer('s1', 1_800_000_000_000)
const s2 = offer('s2', 1_800_000_001_000)
const no = signed(buildDecline({ pubkey: MIKY, suggestion: suggestionOf(s2)!, createdAtMs: 1_800_000_002_000 }))
const said = answeredBy(project, [s1, s2, no], [entry('s3', 'true', 1_800_000_000), entry('s4', 'true', 1_800_000_000), entry('s4', 'false', 1_800_000_100)])
assert.deepEqual(Object.fromEntries(said), { s1: 'suggested', s2: 'declined', s3: 'listed' }, 'a waiting, a declined and a listed signal are answered; one taken off the list is not')
console.log('✅ the finder skips signals the project already suggested, declined or lists, and offers one it took off again')

{
  // A signal taken off the list and offered again: the offer that follows the take-off waits (and shows in Ship);
  // one made before it, on the empty list, lapsed and answers nothing, so the finder may offer it again.
  const on = entry('s5', 'true', 1_800_000_000)
  const off = entry('s5', 'false', 1_800_000_100)
  const stale = offer('s5', 1_800_000_000_500)
  assert.equal(answeredBy(project, [stale], [on, off]).get('s5'), undefined, 'an offer made on an older list answers nothing')
  const fresh = signed(buildSuggestion({ pubkey: CLAUDE, file, answer: listAnswer('s5', off.id), reason: 'A decision', createdAtMs: 1_800_000_200_000 }) as object)
  assert.equal(answeredBy(project, [fresh], [on, off]).get('s5'), 'suggested', 'an offer following the take-off waits')
  console.log('✅ an offer of a signal taken off follows that entry and waits; an older offer lapsed and does not block')
}

const base = { addr: '', title: '', description: '', status: '', author: '', createdAt: 0, contentFolder: TEAM, rootId: '' }
const open = openProjects([
  { ...base, id: 'a', archived: false, stage: 'started' },
  { ...base, id: 'b', archived: false, stage: 'done' },
  { ...base, id: 'c', archived: false, stage: 'dropped' },
  { ...base, id: 'd', archived: true, stage: 'open' },
] as never)
assert.deepEqual(open.map((p) => p.id), ['a'])
console.log('✅ a signal is offered only to open projects, never a finished, cancelled or archived one')
