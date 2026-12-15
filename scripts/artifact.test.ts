/**
 * `file save-artifact` (CLAUD-3; SPEC §13.7): the events a save of Claude's page writes, at the wire — its text
 * change, the signals pinned to it and the comments on their passages — what a review left is not made again, and
 * what Claude says was left out. Offline.
 */
import type { SignedEvent } from '@estiva-app/protocol'
import { planArtifactSaveFromHtml } from '@estiva-app/protocol/artifact-save'
import { after, leftOut, priorSignal, textChange } from '../lib/agent/apps/artifact'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}
const tags = (e: { tags: string[][] }, name: string) => e.tags.filter((t) => t[0] === name).map((t) => t.slice(1).join(' '))

const MAKER = 'a'.repeat(64)
const PERSON = 'e'.repeat(64)
const TEAM = '11111111-2222-4333-8444-555555555555'
const D = '9f0c1f8e-1c1d-4a4e-9a52-6e0f2b7d3c11'
const STORED = { address: `30852:${MAKER}:${D}`, d: D, team: TEAM, maker: MAKER }
const ROOT_ID = 'f'.repeat(64)

const PAGE = `<!doctype html><html><head><title>UX review, week 50</title><script>alert(1)</script>
<link rel="stylesheet" href="https://fonts.example.com/x.css"></head><body>
<h1>UX review</h1>
<p data-signal="decision">We keep the Members dialog for every add.</p>
<p data-comment="Katerina, is this the right default?">The share menu opens on Copy link.</p>
<p>Nothing else here.</p><img src="https://cdn.example.com/shot.png">
</body></html>`

const plan = planArtifactSaveFromHtml(PAGE)
check('the page plans as a save', plan.ok, plan.ok ? '' : plan.reason)
if (!plan.ok) process.exit(1)
check('the save takes the title from the page', plan.title === 'UX review, week 50', String(plan.title))
check('the stored body keeps no script and no outside picture', !/<script|cdn\.example|data-signal|data-comment/.test(plan.body))

const said = leftOut(plan.removed)
check('Claude says the scripts and the outside picture were left out', said.includes('scripts') && said.includes('1 outside picture'), said.join(' | '))

// The text change (§6.2, §13.7)
const change = textChange(STORED, plan.body, ROOT_ID, 'Claude saved this page from a conversation.', 1_765_800_000_000)
check('the text is a kind:1851 on the Artifact, its type said by K', change.kind === 1851 && tags(change, 'a')[0] === STORED.address && tags(change, 'K')[0] === 'osnova.artifact' && tags(change, 'O')[0] === D)
check('it sets the text as estiva-html-1, after the first record', tags(change, 'field')[0] === 'description' && tags(change, 'content-format')[0] === 'estiva-html-1' && tags(change, 'prev')[0] === ROOT_ID)
check('it is filed in the team and carries the agent’s why', tags(change, 'h')[0] === TEAM && change.content.startsWith('Claude saved'))

// Signals and comments, after the change
const CHANGE_ID = 'c'.repeat(64)
const rest = after(STORED, plan, CHANGE_ID, PERSON, 1_765_800_000_002)
const marks = rest.filter((e) => e.kind === 30852)
const comments = rest.filter((e) => e.kind === 1111)
check('one signal for the one marked passage', marks.length === 1, String(marks.length))
const sources = JSON.parse(marks[0]?.tags.find((t) => t[0] === 'set' && t[1] === 'sources')?.[2] ?? '{}')
check('the signal is a decision on the Artifact, pinned to the text change', JSON.stringify(marks[0]?.tags).includes('"decision"') && tags(marks[0], 'o')[0] === D && JSON.stringify(sources).includes(CHANGE_ID))
check('a mark on someone else’s page tells them (§6.1)', tags(marks[0], 'p')[0] === PERSON && tags(marks[0], 't').includes('told'))
check('one comment, Claude’s note, on its passage', comments.length === 1 && comments[0].content === 'Katerina, is this the right default?' && tags(comments[0], 'block').length > 0)
check('the comment names the Artifact by address and by id and type', tags(comments[0], 'A')[0] === STORED.address && tags(comments[0], 'K').join() === '30852,osnova.artifact' && tags(comments[0], 'o')[0] === D && tags(comments[0], 'h')[0] === TEAM)
const mine = after(STORED, plan, CHANGE_ID, undefined, 1)
check('a mark on the page of this key’s own person tells nobody', !mine.some((e) => e.kind === 30852 && tags(e, 'p').length > 0))

// A new version never undoes a review (§13.7)
const blockOf = /data-block="([^"]+)"[^>]*>([^<]*)/g
const ids = [...plan.body.matchAll(blockOf)].map((m) => ({ id: m[1], text: m[2] }))
const decided = ids.find((b) => b.text.startsWith('We keep'))!
const removedSignal = {
  id: 'd'.repeat(64), pubkey: MAKER, kind: 30852, created_at: 1, content: '', sig: '',
  tags: [['d', 'sig-1'], ['k', 'osnova.highlight'], ['h', TEAM], ['set', 'title', 'We keep the Members dialog'], ['set', 'word', 'decision'], ['o', D], ['set', 'sources', JSON.stringify([{ part: [decided.id], pin: CHANGE_ID }])]],
} as SignedEvent
const prior = priorSignal(removedSignal, [])
check('a signal’s word and blocks are read from its first record', prior.word === 'decision' && prior.blocks.includes(decided.id), JSON.stringify(prior))
const again = planArtifactSaveFromHtml(PAGE.replace('<h1>UX review</h1>', '<h1>UX review</h1><p>One more line.</p>'), {
  body: plan.body,
  signals: [prior],
  comments: [{ text: 'Katerina, is this the right default?', blocks: plan.comments[0].blocks }],
})
check('a new version keeps the reviewed passage’s id', again.ok && again.body.includes(`data-block="${decided.id}"`))
check('a mark someone removed is not made again, nor a comment already there', again.ok && again.signals.length === 0 && again.comments.length === 0, again.ok ? `${again.signals.length} signals, ${again.comments.length} comments` : '')

// Over the limit
const big = planArtifactSaveFromHtml(`<html><body>${'<p>Lorem ipsum dolor sit amet, consectetur.</p>'.repeat(14_000)}</body></html>`)
check('a page over 512 KB is refused with its reason', !big.ok && big.bytes > 512_000, big.ok ? 'planned' : big.reason)

if (failures) {
  console.log(`\n${failures} failed`)
  process.exit(1)
}
console.log('\nall passed')
