/**
 * A rate-limit refusal is the agent's to wait out, not the session's (ANA-4).
 *
 * 6 Nov – 4 Dec, about twenty agent calls failed with `query failed:
 * rate-limited: quota exceeded; retry in Ns`, and each time the Claude session
 * typed a wait of 15 to 75 seconds and ran the command again. Every one was the
 * relay's per-minute limit (counted 7 Dec in the session logs; none was Estiva
 * ID's own wait). The relay counts requests in a fixed minute, so waiting the
 * time it names reaches the next one.
 *
 * - A **read** or a **write** refused for the limit is sent once more, after
 *   the wait the relay names. A write's refusal comes before the relay takes
 *   the event, so the same signed event goes again, and a copy that did land
 *   answers `duplicate:`. A second refusal fails as it always did.
 * - **One budget per command**, {@link RATE_LIMIT_WAIT_MS} in all, reads and
 *   writes together: a read's wait and then a write's must not outlast the
 *   Bash tool's two minutes and leave the session not knowing what landed.
 * - A wait the budget cannot cover is not sat through: the call fails at once,
 *   in one line, with the seconds to wait.
 * - Calls refused beside one another (a paged read sends eight at once) share
 *   the wait under way.
 *
 * Each wait prints one line to stderr, so whoever ran the command knows it is
 * waiting and not hung. stdout stays the command's answer alone.
 */
import {
  Relay,
  isRateLimitedRefusal,
  rateLimitHintMs,
  type FileTimes,
  type PublishResult,
  type RelayOptions,
  type SignedEvent,
} from '@estiva-app/protocol'
import type { Signer } from '../nostr/signer'

/** The most one command waits for the relay's rate limit, in all: a little over the relay's minute. */
export const RATE_LIMIT_WAIT_MS = 70_000

/** How long a call refused with no wait named waits before it is sent again. */
const UNNAMED_WAIT_MS = 5_000

const RATE_LIMITED = /rate-limited:[^\n]*/

/** Thrown when the relay asks for a longer wait than the agent sits through. */
export class RateLimitTooLong extends Error {
  constructor(
    readonly waitMs: number,
    capMs = RATE_LIMIT_WAIT_MS,
    waitedMs = 0,
  ) {
    const asks = `The relay's rate limit asks for a wait of ${Math.ceil(waitMs / 1_000)} s`
    const cap = `${Math.round(capMs / 1_000)} s`
    // Said apart, as the live check on 7 Dec showed: "51 s, longer than … 70 s" read as wrong.
    super(
      waitedMs > 0
        ? `${asks} more, and this command has already waited ${Math.round(waitedMs / 1_000)} s of the ${cap} the agent waits in one: run it again after that.`
        : `${asks}, longer than the agent waits in one command (${cap}): run it again after that.`,
    )
    this.name = 'RateLimitTooLong'
  }
}

export interface AgentRelayOptions extends RelayOptions {
  /** The most one command waits, in all ({@link RATE_LIMIT_WAIT_MS}); a test seam. */
  waitCapMs?: number
  /** Told of each wait, in milliseconds; defaults to a line on stderr. */
  onWait?: (ms: number) => void
  /** How a wait is spent; a test seam. */
  sleep?: (ms: number) => Promise<void>
}

export function waitLine(ms: number): string {
  return `The relay's rate limit: waiting ${Math.ceil(ms / 1_000)} s, then sending again.`
}

/** The protocol's {@link Relay}, with the relay's rate limit waited out on reads and writes. */
export class AgentRelay extends Relay {
  private readonly waitCapMs: number
  private readonly onWait: (ms: number) => void
  private readonly sleep: (ms: number) => Promise<void>
  /** How long this command has waited in all. */
  private waited = 0
  /** The wait under way, which calls refused beside it share. */
  private pending: Promise<void> | undefined

  constructor(url: string, signer: Signer, options: AgentRelayOptions = {}) {
    // The protocol's own write wait stays off: it has its own 70 s, which would not share this command's budget.
    super(url, signer, { ...options, writeWaitMs: 0 })
    this.waitCapMs = options.waitCapMs ?? RATE_LIMIT_WAIT_MS
    this.onWait = options.onWait ?? ((ms: number) => console.error(waitLine(ms)))
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /** Every read goes through here or {@link AgentRelay.queryTimes}: `query` and `queryAll` call it. */
  override queryWithMatches(filters: Record<string, unknown>[]) {
    return this.readWaitingOut(() => super.queryWithMatches(filters))
  }

  override queryTimes(filters: Record<string, unknown>[]): Promise<FileTimes[]> {
    return this.readWaitingOut(() => super.queryTimes(filters))
  }

  override async publish(event: SignedEvent): Promise<PublishResult> {
    const result = await super.publish(event)
    if (!isRateLimitedRefusal(result)) return result
    await this.waitOut(result.reason ?? '')
    return super.publish(event)
  }

  private async readWaitingOut<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (error) {
      const refusal = error instanceof Error ? RATE_LIMITED.exec(error.message)?.[0] : undefined
      if (!refusal) throw error
      await this.waitOut(refusal)
      return read()
    }
  }

  /** The wait `refusal` names, shared with one under way, or {@link RateLimitTooLong} when the budget cannot cover it. */
  private async waitOut(refusal: string): Promise<void> {
    if (this.pending) return this.pending
    const named = rateLimitHintMs(refusal) ?? UNNAMED_WAIT_MS
    if (this.waited + named > this.waitCapMs) throw new RateLimitTooLong(named, this.waitCapMs, this.waited)
    // A jitter, so calls told the same seconds do not all come back at the same instant.
    const wait = Math.min(named + Math.random() * 1_000, this.waitCapMs - this.waited)
    this.waited += wait
    this.onWait(wait)
    this.pending = this.sleep(wait).finally(() => {
      this.pending = undefined
    })
    return this.pending
  }
}
