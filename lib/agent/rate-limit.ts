/**
 * A rate-limit refusal is the agent's to wait out, not the session's (ANA-4).
 *
 * 6 Nov – 4 Dec, about twenty agent calls failed with `query failed:
 * rate-limited: quota exceeded; retry in Ns`, and each time the Claude session
 * typed a wait of 15 to 75 seconds and ran the command again. Every one was the
 * relay's per-minute limit (counted 7 Dec in the session logs; none was Estiva
 * ID's own wait). The relay counts requests in a fixed minute, so waiting the
 * time it names always reaches the next one.
 *
 * - A **read** refused for the limit is asked once more, after the wait the
 *   relay names. A second refusal fails as it always did.
 * - A **write** waits through the protocol's own write wait (SHI-69): the
 *   refusal comes before the relay takes the event, so the same signed event is
 *   sent again, and a copy that did land answers `duplicate:`.
 * - A wait longer than {@link RATE_LIMIT_WAIT_MS} is not sat through: the read
 *   fails at once, in one line, with the seconds to wait.
 *
 * Each wait prints one line to stderr, so whoever ran the command knows it is
 * waiting and not hung. stdout stays the command's answer alone.
 */
import {
  RATE_LIMITED_WRITE_WAIT_MS,
  Relay,
  rateLimitHintMs,
  type FileTimes,
  type RelayOptions,
} from '@estiva-app/protocol'
import type { Signer } from '../nostr/signer'

/** The longest the agent waits out one refusal: a little over the relay's minute, the protocol's own write wait. */
export const RATE_LIMIT_WAIT_MS = RATE_LIMITED_WRITE_WAIT_MS

/** How long a read refused with no wait named waits before it is asked again. */
const UNNAMED_WAIT_MS = 5_000

const RATE_LIMITED = /rate-limited:[^\n]*/

/** Thrown when the relay asks for a longer wait than the agent sits through. */
export class RateLimitTooLong extends Error {
  constructor(readonly waitMs: number) {
    super(
      `The relay's rate limit asks for a wait of ${Math.ceil(waitMs / 1_000)} s, longer than the agent waits ` +
        `(${RATE_LIMIT_WAIT_MS / 1_000} s): run it again after that.`,
    )
    this.name = 'RateLimitTooLong'
  }
}

export interface AgentRelayOptions extends RelayOptions {
  /** The longest one wait is sat through ({@link RATE_LIMIT_WAIT_MS}); a test seam. */
  waitCapMs?: number
  /** Told of each read's wait, in milliseconds; defaults to a line on stderr. */
  onWait?: (ms: number) => void
  /** Told when a write starts waiting; defaults to a line on stderr. */
  onWriteWait?: () => void
  /** How a wait is spent; a test seam. */
  sleep?: (ms: number) => Promise<void>
}

export function waitLine(ms: number): string {
  return `The relay's rate limit: waiting ${Math.ceil(ms / 1_000)} s, then asking again.`
}

/** The protocol waits a write out itself and does not say for how long; the relay's minute turns within it. */
export const WRITE_WAIT_LINE = "The relay's rate limit: waiting for its minute to turn, then saving again."

/** The protocol's {@link Relay}, with the relay's rate limit waited out on reads and writes. */
export class AgentRelay extends Relay {
  private readonly waitCapMs: number
  private readonly onWait: (ms: number) => void
  private readonly sleep: (ms: number) => Promise<void>

  constructor(url: string, signer: Signer, options: AgentRelayOptions = {}) {
    const onWait = options.onWait ?? ((ms: number) => console.error(waitLine(ms)))
    const onWriteWait = options.onWriteWait ?? (() => console.error(WRITE_WAIT_LINE))
    const waitCapMs = options.waitCapMs ?? RATE_LIMIT_WAIT_MS
    super(url, signer, {
      ...options,
      writeWaitMs: options.writeWaitMs ?? waitCapMs,
      onWriteWaiting: (event, done) => {
        options.onWriteWaiting?.(event, done)
        onWriteWait()
      },
    })
    this.waitCapMs = waitCapMs
    this.onWait = onWait
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /** Every read goes through here or {@link AgentRelay.queryTimes}: `query` and `queryAll` call it. */
  override queryWithMatches(filters: Record<string, unknown>[]) {
    return this.waitingOut(() => super.queryWithMatches(filters))
  }

  override queryTimes(filters: Record<string, unknown>[]): Promise<FileTimes[]> {
    return this.waitingOut(() => super.queryTimes(filters))
  }

  private async waitingOut<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read()
    } catch (error) {
      const refusal = error instanceof Error ? RATE_LIMITED.exec(error.message)?.[0] : undefined
      if (!refusal) throw error
      const named = rateLimitHintMs(refusal) ?? UNNAMED_WAIT_MS
      if (named > this.waitCapMs) throw new RateLimitTooLong(named)
      // A jitter, so reads told the same seconds do not all come back at the same instant.
      const wait = Math.min(named + Math.random() * 1_000, this.waitCapMs)
      this.onWait(wait)
      await this.sleep(wait)
      return read()
    }
  }
}
