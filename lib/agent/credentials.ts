/**
 * Signing as a service identity, from a process with no person in it.
 *
 * `estivaIdSigner` already holds the shape this needs — it takes a token and a
 * `renew` callback and never sees a key. What it does not do is *obtain* a
 * token, because in the browser that is the sign-in flow's job. A bot has
 * nobody to sign in, so its token comes from the client-credentials grant
 * instead: an app authenticates as itself with a secret and receives a
 * short-lived token for the role identity it is registered to act as.
 *
 * The secret is exchanged for a token rather than *being* one, which is what
 * keeps a short TTL meaningful. It also makes anything using this a
 * **confidential client** — server-side only. A secret in a browser bundle is
 * not a secret, and this module has no business running there.
 *
 * ## The renewal is the point
 *
 * The TTL is `JWT_TTL_SECONDS` on the identity service, and **the number is not
 * what the code's default suggests**: the default is 600, and production was
 * measured issuing 3600. Do not hardcode either — read `expires_in`, which is
 * why nothing here states a duration.
 *
 * Whatever it is, it is shorter than plenty of useful work. Without a `renew`, a
 * long read fails partway through with `SignerTokenExpired` and nothing on
 * screen explaining why — the exact failure PEEK-108 fixed on the browser side,
 * which had shipped with no handler for that error at all. Repeating it here
 * would be repeating a known bug in a place where nobody is watching a screen.
 *
 * So renewal is wired in by construction rather than offered as an option.
 * There is no way to build one of these without it.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { estivaIdSigner, type Signer } from '../nostr/signer'

export interface ServiceCredentials {
  clientId: string
  clientSecret: string
  /** Origin of the identity service. Defaults to `ESTIVA_ID_BASE`. */
  base?: string
  /** Where they were read from, named in a refusal so the line says which credential to fix. */
  source?: CredentialSource
}

/**
 * Where the credential this process is using actually came from.
 *
 * Reported because two surfaces of one client can disagree about it and nothing
 * says so. On a Windows machine with WSL, a packaged Desktop extension is given
 * its credential by Desktop from the OS keychain, while a Claude Code session in
 * the same account reads `~/.estiva-agent.env` inside the distro — two
 * credentials, two homes, drifting apart silently. Re-issuing either **revokes**
 * the other, because minting replaces, so the first symptom is one surface
 * failing `invalid_client` for no visible reason (PEEK-168).
 */
export interface CredentialSource {
  /** `environment` when the process was handed them, `file` when it read them. */
  from: 'environment' | 'file' | 'mixed'
  /** The file that was read or looked for, whichever happened. */
  file: string
  fileState: 'read' | 'absent' | 'unreadable'
  /** Where the secret itself came from: the place a refused credential is fixed. */
  secretFrom?: 'environment' | 'file'
}

/** Credentials with the default already applied, so callers need no `??`. */
export interface ResolvedCredentials extends ServiceCredentials {
  base: string
  source: CredentialSource
}

export interface TokenResponse {
  access_token: string
  token_type: string
  /** The role identity this token signs as — `sub` in the JWT. */
  pubkey: string
  expires_in?: number
  /**
   * The kinds this credential may sign, as Estiva ID sees it.
   *
   * Optional because a deployment predating PEEK-172 does not send it, and an
   * agent that refused to start against an older identity service would trade a
   * quiet failure for a loud one at the wrong moment. Absent means "unknown",
   * never "none" — see `mayPublish`.
   */
  allowed_kinds?: number[]
  /**
   * A NIP-OA tag proving which person this identity belongs to (PEEK-164).
   *
   * `["auth", owner_pubkey, conditions, sig]`, signed by the owner's key over a
   * statement naming *this* agent's key. Estiva ID is the only party that can
   * make one — it custodies both halves — and Buzz verifies it without trusting
   * anybody, recording the result in `users.agent_owner_pubkey`.
   *
   * Absent for three different reasons, none of them an error: an identity
   * service predating this feature, a role identity that belongs to the
   * workspace rather than a person (`Relay Operator`), or an owner who is no
   * longer active. The agent works in all three; it just cannot prove who
   * steers it.
   */
  owner_attestation?: [string, string, string, string]
}

/**
 * Whether a ceiling permits a kind, when the ceiling is known at all.
 *
 * **Unknown permits everything**, deliberately. This exists to stop an agent
 * offering what cannot work; it is not an authorisation check, and Estiva ID
 * enforces the real one server-side regardless. Treating an absent ceiling as
 * empty would silently disable every write against an older deployment —
 * turning a diagnostic into an outage.
 */
export function mayPublish(allowedKinds: number[] | undefined, kind: number): boolean {
  return allowedKinds === undefined || allowedKinds.includes(kind)
}

const DEFAULT_ID_BASE = 'https://id.estiva.app'

const trimSlashes = (url: string) => url.replace(/\/+$/, '')

/**
 * Exchange a client id and secret for a short-lived token.
 *
 * A `401` here is nearly always a rotated secret rather than a typo: re-issuing
 * a credential for an identity **replaces** the old one, so a secret that
 * worked yesterday failing today is the expected shape of that, not a mystery.
 *
 * The request is plain OAuth 2.0 (RFC 6749 §4.4): a form body, and the client
 * id and secret in `Authorization: Basic`, each form-urlencoded first
 * (§2.3.1). Estiva ID's own JSON format is being removed.
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/sign-in-is-plain-oauth.md
 */
export async function clientCredentialsToken({
  clientId,
  clientSecret,
  base = DEFAULT_ID_BASE,
  source,
}: ServiceCredentials): Promise<TokenResponse> {
  const encode = (part: string) => new URLSearchParams({ p: part }).toString().slice(2)
  const basic = Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString('base64')
  let response: Response
  try {
    response = await fetch(`${trimSlashes(base)}/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
    })
  } catch (error) {
    throw new Error(unreachable(base, error), { cause: error })
  }

  const text = await response.text()
  if (!response.ok) {
    const unanswered = notAnswered(response.status, text)
    if (unanswered) throw new Error(unanswered)
    let detail = oneLine(text)
    let code: string | undefined
    try {
      // RFC 6749 §5.2 (`{ error: 'invalid_client', error_description? }`), or
      // the service's own shape for anything else, a 500 included.
      const body = JSON.parse(text) as {
        error?: string | { message?: string }
        error_description?: string
      }
      if (typeof body.error === 'string') {
        code = body.error
        detail = [body.error, body.error_description].filter(Boolean).join(': ')
      } else detail = body.error?.message ?? detail
    } catch {
      // keep the raw text: not markup (notAnswered took that), so it is the service's own words
    }
    /*
      The one refusal a person fixes on this machine, so it names which
      credential and where it was read from. A re-issued credential replaces the
      old one, so "worked yesterday" is the usual shape of this (PEEK-168).
    */
    // States where the secret is and nothing to do: text that reaches a model never instructs (CLAUDE.md).
    if (code === 'invalid_client') {
      throw new Error(
        `Estiva ID refused the credential ${clientId} (invalid_client): ` +
          `${source ? `the secret in ${describeSource(source)}` : 'its secret'} is wrong or was re-issued.`,
      )
    }
    throw new Error(`POST /token → ${response.status} ${detail}`)
  }
  return JSON.parse(text) as TokenResponse
}

function describeSource(source: CredentialSource): string {
  const from = source.secretFrom ?? (source.from === 'mixed' ? 'environment' : source.from)
  return from === 'environment' ? 'the environment variable ESTIVA_ID_CLIENT_SECRET' : source.file
}

/** Up to 200 characters of a body, on one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** A body that is a web page rather than an answer: a proxy's error page, not the service's words. */
function isMarkup(text: string): boolean {
  return /^\s*(<!doctype html|<html|<!--|<\?xml|<head|<body)/i.test(text)
}

/**
 * The line for a request Estiva ID never answered itself — a web page from the
 * proxy in front of it (Cloudflare's 52x, a 502/503/504), or nothing at all —
 * or undefined when the service answered in its own words.
 *
 * Between 17 Nov and 5 Dec about eight calls printed `POST /token → 530
 * <!doctype html>…` and the session could not tell an outage from a bad
 * credential (ANA-3). An outage is waited out; a credential is fixed.
 */
export function notAnswered(status: number, body: string): string | undefined {
  const proxy = status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530)
  if (status >= 500 && (isMarkup(body) || (proxy && !body.trim().startsWith('{')) || !body.trim())) {
    return `Estiva ID did not answer (${status}); try again in a minute.`
  }
  // A page on a 4xx is something in front of Estiva ID blocking the request (an access rule, a firewall):
  // waiting will not fix it, and it says nothing about the credential.
  if (isMarkup(body)) return `Something in front of Estiva ID refused the request (${status}) with a web page, not Estiva ID's own answer.`
  return undefined
}

/** The network causes a request that never reached Estiva ID ends in, in words. */
const NETWORK_CAUSES: Record<string, string> = {
  ECONNREFUSED: 'the connection was refused',
  ECONNRESET: 'the connection was cut',
  ENOTFOUND: 'its name does not resolve',
  EAI_AGAIN: 'its name could not be looked up',
  ETIMEDOUT: 'the connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'the connection timed out',
  ENETUNREACH: 'the network is unreachable',
  EHOSTUNREACH: 'the host is unreachable',
  UND_ERR_SOCKET: 'the connection was cut',
}

/**
 * The line for a token request that never reached Estiva ID: offline, a name
 * that does not resolve, a refused connection. Node's fetch says only `fetch
 * failed` and keeps the reason in `cause` (ANA-5).
 */
export function unreachable(base: string, error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause
  const code = typeof cause?.code === 'string' ? cause.code : undefined
  // Not the network: the address itself is wrong, and waiting will not fix it.
  if (code === 'ERR_INVALID_URL') return `Estiva ID's address "${oneLine(base)}" is not a URL; it needs to start with https://.`
  if (code && /CERT|SSL|TLS|SELF_SIGNED/.test(code)) {
    return `Estiva ID at ${base} answered with a certificate this machine refuses (${code}).`
  }
  let host = base
  try {
    host = new URL(base).host
  } catch {
    // keep the base as given
  }
  const why =
    (code && NETWORK_CAUSES[code]) ??
    code ??
    (typeof cause?.message === 'string' && cause.message ? oneLine(cause.message) : undefined) ??
    oneLine(error instanceof Error ? error.message : String(error))
  return `Estiva ID could not be reached at ${host} (${why}); check the connection or try again in a minute.`
}

/**
 * The one line a failure is printed as, by the CLI and the MCP server alike.
 *
 * Rewrites the failures whose own text is no use to whoever reads it, and
 * leaves every other message as it is:
 * - `/sign` refused with a proxy's web page (its text comes from
 *   `@estiva-app/identity`, which keeps the first 200 characters of the body);
 * - the relay refusing a NIP-98 auth event signed outside its ±60 s window,
 *   which is a clock off on this machine or signing queued behind a burst;
 * - any other message carrying a web page, cut before the markup.
 */
export function plainFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const status = (error as { status?: unknown } | null)?.status
  if (error instanceof Error && error.name === 'SignRefused' && typeof status === 'number') {
    // The identity signer has already unwrapped a JSON error into its words: only a page or nothing is rewritten.
    const reason = message.split(' — ').slice(1).join(' — ')
    const unanswered = !reason.trim() || isMarkup(reason) ? notAnswered(status, reason) : undefined
    if (unanswered) return unanswered
  }

  // Buzz's two wordings (buzz-auth nip98.rs, error.rs): with the delta, and without it.
  const skew = /timestamp outside ±(\d+)s window(?: \(delta: (-?\d+)s\))?/.exec(message)
  if (skew) {
    const off = skew[2] === undefined ? 'off' : `${Math.abs(Number(skew[2]))} s off`
    return (
      `The relay refused a sign-in signed ${off} its clock (it allows ${skew[1]} s): ` +
      "this machine's clock is off, or signing waited behind a burst of calls."
    )
  }

  // Only a page that follows a status or a dash, as a response body does: a title quoting `<body>` is not cut.
  const markup = /(?:\b[1-5]\d\d|—|:)\s*(?=<!doctype html|<html\b|<head\b|<body\b|<!--)/i.exec(message)
  if (markup) {
    const before = message.slice(0, markup.index + markup[0].length).replace(/[\s—:-]+$/, '')
    return `${before} (a web page, not the service's own error)`
  }
  return message.replace(/\s*\n\s*/g, ' ')
}

/**
 * A `Signer` backed by a service credential, renewing itself as it goes.
 *
 * `Store` cannot tell this from a signed-in person's signer or from a local
 * secret key, which is the whole point of the seam — nothing in `src/` changes
 * to support an agent.
 *
 * The `pubkey` comes from the token rather than from configuration. A caller
 * does not get to declare whose signature it will receive; the identity service
 * decides that from the credential, and disagreeing with it would only produce
 * events the relay rejects as unsigned by their author.
 */
export interface ServiceSigner {
  signer: Signer
  /**
   * The ceiling the first token reported, or undefined against an identity
   * service predating PEEK-172.
   *
   * Carried here rather than added to `lib/nostr/signer.ts`, which is a verbatim
   * copy of estiva-ship's and must stay one — `diff -r` and the conformance test
   * both depend on it. An agent-only fact belongs in the agent-only module.
   */
  allowedKinds?: number[]
  /**
   * The person this identity works for: the owner key of the NIP-OA attestation
   * Estiva ID minted with the live token, or undefined when it sent none.
   * `ship journal` accepts a decision only from them (THE-29).
   */
  owner: () => string | undefined
  /**
   * Headers proving who owns this identity, for `new Relay(url, signer, headers)`.
   *
   * **A function, and it must be called per request rather than once.** The
   * attestation arrives with the token and is re-minted on every renewal, which
   * happens invisibly under `estivaIdSigner`. Reading it once at construction
   * would work until the first expiry and then start sending a stale tag — and a
   * stale tag on a closed relay is a `403 relay_membership_required`, which
   * reads as an admission problem rather than an expiry.
   *
   * Returns `{}` when there is nothing to prove, so the relay client sends
   * exactly what it sent before this existed.
   */
  relayHeaders: () => Record<string, string>
}

/** The header Buzz reads a NIP-OA attestation from — `bridge.rs`, `media.rs`. */
export const AUTH_TAG_HEADER = 'x-auth-tag'

export async function serviceIdentitySigner(
  credentials: ServiceCredentials,
  /**
   * Observation only. A renewal is invisible by design — that is the feature —
   * which also makes it impossible to prove it ever happened. `scripts/
   * agent-renewal-soak.ts` uses this to watch for one across a real TTL.
   */
  { onRenew }: { onRenew?: (ok: boolean) => void } = {},
): Promise<ServiceSigner> {
  const base = trimSlashes(credentials.base ?? DEFAULT_ID_BASE)
  const first = await clientCredentialsToken({ ...credentials, base })

  /*
    The live attestation, replaced by each renewal alongside the access token.

    Held in a mutable binding for the same reason `estivaIdSigner` holds the
    bearer in one: the two are minted together by the same response and must not
    drift apart. A renewal that refreshed the token and left the tag behind would
    keep working on an open relay and fail on a closed one.
  */
  let attestation = first.owner_attestation

  const signer = estivaIdSigner({
    base,
    // A long-lived MCP server signs on a held token: an outage after sign-in meets `/sign`, not `/token` (ANA-5).
    fetch: (input, init) =>
      fetch(input, init).catch((error: unknown) => {
        throw new Error(unreachable(base, error), { cause: error })
      }),
    pubkey: first.pubkey,
    token: first.access_token,
    /*
      Called by `estivaIdSigner` on a 401, once per signature and never twice —
      a second 401 after a successful renewal is a token the service will not
      accept, and retrying that in a loop turns one refused signature into a hot
      loop against the identity service.

      Returning `null` rather than throwing keeps a renewal failure reported as
      the expiry it is, instead of replacing it with whatever went wrong here.
    */
    renew: async () => {
      try {
        const renewed = await clientCredentialsToken({ ...credentials, base })
        // Both halves, from the one response. See `attestation` above.
        attestation = renewed.owner_attestation
        onRenew?.(true)
        return renewed.access_token
      } catch {
        onRenew?.(false)
        return null
      }
    },
  })

  return {
    signer,
    allowedKinds: first.allowed_kinds,
    owner: () => attestation?.[1],
    relayHeaders: (): Record<string, string> =>
      // The raw JSON array is the wire format — `verify_auth_tag` parses the
      // header value with `serde_json::from_str` and expects an array of four
      // strings, not an object and not a bare signature.
      attestation ? { [AUTH_TAG_HEADER]: JSON.stringify(attestation) } : {},
  }
}

/**
 * Where the credentials file lives when nothing says otherwise.
 *
 * A file rather than only environment variables, because the client that
 * matters cannot set environment variables. Claude Desktop launches this server
 * with `wsl.exe -e`, which runs a program directly — no login shell, no
 * profile, nothing exported. A server that could only read `process.env` would
 * work from every terminal and fail in the one place it is actually used.
 *
 * Kept out of `claude_desktop_config.json` deliberately (PEEK-158). That file is
 * plaintext, gets copied between machines and pasted into bug reports; a path is
 * safe there in a way a secret is not.
 */
const DEFAULT_CREDENTIALS_FILE = '.estiva-agent.env'

/** `KEY=value` lines, `#` comments, optional surrounding quotes. */
function parseEnvFile(contents: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of contents.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const key = trimmed.slice(0, at).trim()
    let value = trimmed.slice(at + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

/**
 * The credential this process was given, from the environment or from a file.
 *
 * The environment wins when both are present, so a terminal can override the
 * file without editing it.
 *
 * ## The refusal describes state, it does not issue instructions
 *
 * An earlier version of this told the caller to run
 * `set -a; . ~/.estiva-agent.env; set +a`. Claude Desktop read that, correctly
 * identified shell commands arriving through tool output as indistinguishable
 * from a prompt injection, and refused to act on it — which is exactly what a
 * model should do with instructions that did not come from its user.
 *
 * So error text here states what was looked for and where, and says plainly
 * that the fix is not available from inside a conversation. **Never put a
 * command to run into anything that reaches a model.** The same rule applies to
 * every message in `scripts/mcp-server.ts`.
 */
export function loadCredentials(env: NodeJS.ProcessEnv = process.env): ResolvedCredentials {
  const fromEnv = {
    clientId: env.ESTIVA_ID_CLIENT_ID?.trim(),
    clientSecret: env.ESTIVA_ID_CLIENT_SECRET?.trim(),
    base: env.ESTIVA_ID_BASE?.trim(),
  }

  const home = env.HOME ?? homedir()
  const file = env.ESTIVA_AGENT_ENV_FILE?.trim() || join(home, DEFAULT_CREDENTIALS_FILE)

  let fromFile: Record<string, string> = {}
  let fileState: 'read' | 'absent' | 'unreadable' = 'absent'
  if (existsSync(file)) {
    try {
      fromFile = parseEnvFile(readFileSync(file, 'utf8'))
      fileState = 'read'

      /*
        Advisory only, and on stderr. A secret readable by every account on the
        machine is worth saying out loud, but refusing to start over it would
        strand somebody whose filesystem cannot represent the permission at all
        — /mnt/c under WSL being exactly that case.
      */
      const mode = statSync(file).mode & 0o077
      if (mode !== 0) {
        console.error(`estiva: ${file} is readable by others (mode ${(statSync(file).mode & 0o777).toString(8)})`)
      }
    } catch {
      fileState = 'unreadable'
    }
  }

  const clientId = fromEnv.clientId || fromFile.ESTIVA_ID_CLIENT_ID
  const clientSecret = fromEnv.clientSecret || fromFile.ESTIVA_ID_CLIENT_SECRET

  if (!clientId || !clientSecret) {
    const where = {
      read: `a credentials file exists at ${file} but does not define both values`,
      absent: `no credentials file at ${file}`,
      unreadable: `a credentials file at ${file} could not be read`,
    }[fileState]

    throw new Error(
      'No Estiva credentials are available to this process. ' +
        'ESTIVA_ID_CLIENT_ID and ESTIVA_ID_CLIENT_SECRET are unset in the environment, and ' +
        `${where}. ` +
        'This is local machine setup on the host running the server, and it cannot be ' +
        'resolved from within a conversation.',
    )
  }

  /*
    Which half won, per value rather than overall. A machine that has both a
    file and an environment variable is the normal state for somebody who set
    the file up first and then installed the extension, and "mixed" is the
    honest answer there — it is also the state most likely to surprise
    somebody, because half their configuration is being ignored.
  */
  const idFrom = fromEnv.clientId ? 'environment' : 'file'
  const secretFrom = fromEnv.clientSecret ? 'environment' : 'file'

  return {
    clientId,
    clientSecret,
    base: fromEnv.base || fromFile.ESTIVA_ID_BASE || DEFAULT_ID_BASE,
    source: {
      from: idFrom === secretFrom ? idFrom : 'mixed',
      file,
      fileState,
      secretFrom,
    },
  }
}
