/**
 * The workspace's list (`kind:13534`), for the tests' fake relays: a manifest counts only while its signer is on it as an
 * app (SPEC §2.1), so a relay whose list names no app has none at all.
 */
import type { SignedEvent } from '@estiva-app/protocol'

/** `events` with every manifest's signer on the workspace's list as an app: the list among them, or one of its own with `people` as members. */
export function withAddedApps(events: readonly SignedEvent[], ...people: string[]): SignedEvent[] {
  const keys = new Set(events.filter((e) => e.kind === 31990).map((e) => e.pubkey))
  const apps = [...keys].map((key) => ['member', key, 'app', 'service'])
  if (events.some((e) => e.kind === 13534)) return events.map((e) => (e.kind === 13534 ? { ...e, tags: [...e.tags, ...apps] } : e))
  return [...events, { id: '13534'.padEnd(64, '0'), pubkey: 'f'.repeat(64), created_at: 1, kind: 13534, tags: [...people.map((key) => ['member', key, 'member']), ...apps], content: '', sig: '' }]
}
