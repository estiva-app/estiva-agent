/**
 * The client-credentials request on the wire is plain OAuth 2.0 (RFC 6749 §4.4,
 * §2.3.1), and an RFC 6749 §5.2 refusal still reads as one. Estiva ID is
 * dropping its own JSON format, so a JSON request would stop working.
 * why: https://github.com/estiva-app/estiva-docs/blob/main/decisions/sign-in-is-plain-oauth.md
 */
import { SignRefused } from '@estiva-app/identity'
import { clientCredentialsToken, serviceIdentitySigner, type CredentialSource } from '../lib/agent/credentials'
import { failureLine } from '../lib/agent/cli'

let failures = 0
function check(label: string, condition: boolean, detail = '') {
  console.log(`${condition ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures++
}

/** One token request against a service answering `status` with `payload`: what was sent, and the error's message. */
async function exchange(
  status: number,
  payload: unknown,
  clientSecret = 's',
  base = 'http://id.test',
  source?: CredentialSource,
) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v
    calls.push({ url: String(input), headers, body: String(init?.body ?? '') })
    return { ok: status < 400, status, text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)) } as Response
  }) as typeof fetch
  try {
    await clientCredentialsToken({ clientId: 'claude-miky', clientSecret, base, source })
    return { calls, message: null }
  } catch (error) {
    return { calls, message: (error as Error).message }
  } finally {
    globalThis.fetch = original
  }
}

console.log('— the request —')
{
  // A secret with the characters §2.3.1's encoding exists for.
  const { calls } = await exchange(200, { access_token: 't', token_type: 'Bearer', pubkey: 'a'.repeat(64), expires_in: 600 }, 'a:b+c d/é', 'http://id.test/')
  const [call] = calls
  check('one POST to the token endpoint', calls.length === 1 && call?.url === 'http://id.test/token')
  check('the body is a form', call?.headers['content-type'] === 'application/x-www-form-urlencoded', call?.headers['content-type'])
  const form = new URLSearchParams(call?.body ?? '')
  check('it names the client-credentials grant and nothing else, the secret included', form.get('grant_type') === 'client_credentials' && [...form.keys()].length === 1, call?.body)
  const [scheme, encoded] = (call?.headers.authorization ?? '').split(' ')
  const decoded = Buffer.from(encoded ?? '', 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  const part = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '))
  check('the id and secret go in Basic, each form-urlencoded first', scheme === 'Basic' && part(decoded.slice(0, colon)) === 'claude-miky' && part(decoded.slice(colon + 1)) === 'a:b+c d/é', decoded)
}

console.log('\n— a refusal —')
{
  const source: CredentialSource = { from: 'file', file: '/home/x/.estiva-agent.env', fileState: 'read' }
  const { message } = await exchange(401, { error: 'invalid_client', error_description: 'Unknown or disabled app' }, 'wrong', 'http://id.test', source)
  // `doctor` tells a rotated secret apart by this word.
  check(
    'a wrong secret prints one line naming the credential and the file its secret is in, still saying invalid_client',
    message ===
      'Estiva ID refused the credential claude-miky (invalid_client): the secret in /home/x/.estiva-agent.env is wrong or was re-issued.',
    message ?? 'resolved',
  )
  const fromEnv = await exchange(401, { error: 'invalid_client' }, 'wrong', 'http://id.test', { ...source, from: 'environment' })
  check('a secret from the environment says so', fromEnv.message?.includes('the secret in the environment variable ESTIVA_ID_CLIENT_SECRET is wrong') === true, fromEnv.message ?? 'resolved')
  // The id from the environment, the secret from the file: the line names where the secret is, not both.
  const mixed = await exchange(401, { error: 'invalid_client' }, 'wrong', 'http://id.test', { ...source, from: 'mixed', secretFrom: 'file' })
  check('a mixed setup names only where the secret is', mixed.message?.includes('the secret in /home/x/.estiva-agent.env is wrong') === true, mixed.message ?? 'resolved')
  const unknown = await exchange(401, { error: 'invalid_client' }, 'wrong')
  check('with no source it names no place', unknown.message === 'Estiva ID refused the credential claude-miky (invalid_client): its secret is wrong or was re-issued.', unknown.message ?? 'resolved')
}
{
  // What 17 Nov – 5 Dec printed: Cloudflare's page in front of Estiva ID (ANA-3).
  const page = '<!doctype html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<head><title>Origin is unreachable</title></head>'
  const { message } = await exchange(530, page)
  check('a proxy page reads as Estiva ID not answering, with no markup', message === 'Estiva ID did not answer (530); try again in a minute.', message ?? 'resolved')
  check('and prints as one line', failureLine(new Error(message ?? '')) === 'Failed: Estiva ID did not answer (530); try again in a minute.')
  const empty = await exchange(502, '')
  check('an empty 502 is not answering too', empty.message === 'Estiva ID did not answer (502); try again in a minute.', empty.message ?? 'resolved')
}
{
  const { message } = await exchange(500, 'Something went wrong')
  check("a plain-text 500 keeps the service's own words", message === 'POST /token → 500 Something went wrong', message ?? 'resolved')
}

console.log('\n— Estiva ID not reachable at all (ANA-5) —')
{
  /** The real fetch against `base`: what Node itself says when nothing answers. */
  const reach = async (base: string) => {
    try {
      await clientCredentialsToken({ clientId: 'claude-miky', clientSecret: 's', base })
      return 'resolved'
    } catch (error) {
      return failureLine(error)
    }
  }
  const { createServer } = await import('node:net')
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
  const closed = await reach(`http://127.0.0.1:${port}`)
  check(
    'a refused connection says Estiva ID could not be reached and why, in one line',
    closed === `Failed: Estiva ID could not be reached at 127.0.0.1:${port} (the connection was refused); check the connection or try again in a minute.`,
    closed,
  )
  // Node's own shape for a name that does not resolve, without asking this machine's resolver.
  const original = globalThis.fetch
  const failing = (cause: object) =>
    (async () => {
      throw new TypeError('fetch failed', { cause })
    }) as typeof fetch
  globalThis.fetch = failing({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND estiva-id.invalid' })
  const nowhere = await reach('https://estiva-id.invalid')
  check(
    'a name that does not resolve says so, not "fetch failed"',
    nowhere === 'Failed: Estiva ID could not be reached at estiva-id.invalid (its name does not resolve); check the connection or try again in a minute.',
    nowhere,
  )
  globalThis.fetch = failing({ code: 'CERT_HAS_EXPIRED' })
  const expired = await reach('https://id.test')
  check('a refused certificate is not told to check the connection', expired === 'Failed: Estiva ID at https://id.test answered with a certificate this machine refuses (CERT_HAS_EXPIRED).', expired)
  // Signed in, then Estiva ID drops: a held token's next `/sign` meets the outage (the MCP server's case).
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/token')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 't', token_type: 'Bearer', pubkey: 'a'.repeat(64), expires_in: 600 }) } as Response
    }
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
  }) as typeof fetch
  const { signer } = await serviceIdentitySigner({ clientId: 'claude-miky', clientSecret: 's', base: 'https://id.test' })
  const mid = await signer
    .sign({ kind: 1, created_at: 1, tags: [], content: '', pubkey: signer.pubkey })
    .then(() => 'resolved', (error: unknown) => failureLine(error))
  check(
    'an outage after sign-in says the same line when signing, not "fetch failed"',
    mid === 'Failed: Estiva ID could not be reached at id.test (the connection was refused); check the connection or try again in a minute.',
    mid,
  )
  globalThis.fetch = original
  const bad = await reach('id.estiva.app')
  check('an address with no scheme says the address is wrong, not the network', bad === 'Failed: Estiva ID\'s address "id.estiva.app" is not a URL; it needs to start with https://.', bad)
}

console.log('\n— a failure after sign-in —')
{
  const refused = new SignRefused(530, 'Estiva ID refused to sign kind:27235 — <!DOCTYPE html>\n<html lang="en-US"><head>')
  check('a /sign refused with a proxy page reads as Estiva ID not answering', failureLine(refused) === 'Failed: Estiva ID did not answer (530); try again in a minute.', failureLine(refused))
  const words = new SignRefused(403, 'Estiva ID refused to sign kind:9 — kind not allowed')
  check("a /sign refusal in the service's words is kept", failureLine(words) === 'Failed: Estiva ID refused to sign kind:9 — kind not allowed', failureLine(words))
  const busy = new SignRefused(503, 'Estiva ID refused to sign kind:9 — database unavailable')
  check("a /sign 503 in the service's own words keeps them", failureLine(busy) === 'Failed: Estiva ID refused to sign kind:9 — database unavailable', failureLine(busy))
}
{
  const skew = new Error('NIP-98 HTTP Auth verification failed: event timestamp outside ±60s window (delta: 68s)')
  check(
    'a clock-skew refusal says how far off, and instructs nothing',
    failureLine(skew) ===
      "Failed: The relay refused a sign-in signed 68 s off its clock (it allows 60 s): this machine's clock is off, or signing waited behind a burst of calls.",
    failureLine(skew),
  )
  const bare = new Error('auth event timestamp outside ±60s window')
  check('the wording without a delta still reads as the clock', failureLine(bare).startsWith('Failed: The relay refused a sign-in signed off its clock (it allows 60 s)'), failureLine(bare))
}
{
  const other = new Error('GET https://relay.test/x → 502 <html><body>Bad gateway</body></html>')
  const line = failureLine(other)
  check('any other failure carrying a page is cut before the markup', line === "Failed: GET https://relay.test/x → 502 (a web page, not the service's own error)", line)
  const quoted = new Error('Not saved: the title "Fix <body> overflow" is taken')
  check('a message quoting markup in its words is not cut', failureLine(quoted) === `Failed: ${quoted.message}`, failureLine(quoted))
}
{
  const blocked = await exchange(403, '<!DOCTYPE html><html><head><title>Access denied</title></head></html>')
  check('a page on a 4xx is not told to wait', blocked.message === "Something in front of Estiva ID refused the request (403) with a web page, not Estiva ID's own answer.", blocked.message ?? 'resolved')
}
{
  // A 500 still comes back in the service's own shape.
  const { message } = await exchange(500, { error: { code: 'internal', message: 'Something went wrong' } })
  check("a server error says the service's message", message === 'POST /token → 500 Something went wrong', message ?? 'resolved')
}

process.exit(failures === 0 ? 0 : 1)
