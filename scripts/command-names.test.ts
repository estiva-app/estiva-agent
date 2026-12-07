/**
 * A guessed command names the right one, and `file` reaches the agent without
 * taking the system's file(1) away (ANA-1).
 *
 * 6–20 Nov, 21 calls guessed `ship file …` or `peek file …` and were answered
 * with Ship's or Peek's own command list, never naming `file`. These run the
 * installed wrapper through links named as `npm link` names them, with no
 * credentials: an unknown command is answered before anything connects.
 *
 *   npx tsx scripts/command-names.test.ts
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unknownCommand } from '../lib/agent/cli'
import { fileApp } from '../lib/agent/apps/file'
import { peekApp } from '../lib/agent/apps/peek'
import { shipApp } from '../lib/agent/apps/ship'

let failures = 0
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
  if (!ok) {
    failures++
    if (detail !== undefined) console.log('     got:', detail)
  }
}

const apps = [shipApp, peekApp, fileApp]
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wrapper = join(repo, 'bin', 'estiva-cli')

// The answer, from the real apps.
{
  const said = unknownCommand(apps, shipApp, ['file', 'show', 'x'])
  check('`ship file show` names `file show`', said === '"ship file" is not a command: run `file show …`.', said)
  const peek = unknownCommand(apps, peekApp, ['file', 'show'])
  check('`peek file show` names `file show`', peek === '"peek file" is not a command: run `file show …`.', peek)
  const bare = unknownCommand(apps, shipApp, ['file'])
  check('`ship file` alone names `file` and its commands', bare.startsWith('"ship file" is not a command: `file` is its own command. Its commands: create, show'), bare)
  const owned = unknownCommand(apps, peekApp, ['describe'])
  check('a command only another app has names that app', owned === '"peek describe" is not a command: run `file describe …`.', owned)
  const unknown = unknownCommand(apps, shipApp, ['wibble'])
  check('a word no app has lists this app’s commands', unknown.startsWith('Unknown command "ship wibble". Available: ') && unknown.includes('show'), unknown)
  check('every answer is one line', [said, peek, bare, owned, unknown].every((line) => !line.includes('\n')))
}

// The wrapper's list of agent `file` words is the app's own.
{
  const line = readFileSync(wrapper, 'utf8').match(/^FILE_COMMANDS="([^"]*)"/m)?.[1] ?? ''
  const listed = line.split(' ').sort()
  const actual = fileApp.commands.map((c) => c.name).sort()
  check('bin/estiva-cli names every `file` command and no other', JSON.stringify(listed) === JSON.stringify(actual), { listed, actual })
}

// Through the wrapper, as `npm link` installs it: no credentials, nothing connects.
{
  const dir = mkdtempSync(join(tmpdir(), 'ana1-'))
  for (const name of ['ship', 'peek', 'file']) symlinkSync(wrapper, join(dir, name))
  writeFileSync(join(dir, 'empty.env'), '')
  const env = { ...process.env, HOME: dir, ESTIVA_AGENT_ENV: join(dir, 'empty.env'), PATH: `${dir}:${process.env.PATH}` }
  const via = (name: string, ...args: string[]) => spawnSync(join(dir, name), args, { env, encoding: 'utf8', cwd: dir })

  const ship = via('ship', 'file', 'show', '30023:abc:def')
  check('`ship file show …` through the wrapper answers one line naming `file show`', ship.status === 1 && ship.stderr.trim() === '"ship file" is not a command: run `file show …`.', ship.stderr)
  const peek = via('peek', 'file', 'show', '30023:abc:def')
  check('`peek file show …` through the wrapper answers one line naming `file show`', peek.status === 1 && peek.stderr.trim() === '"peek file" is not a command: run `file show …`.', peek.stderr)

  writeFileSync(join(dir, 'notes.txt'), 'plain words\n')
  const system = via('file', 'notes.txt')
  check('`file <a path>` is still the system’s file(1)', system.status === 0 && /notes\.txt: .*text/.test(system.stdout), system.stdout + system.stderr)
  // A second checkout's `file` on PATH too (a worktree beside the linked clone): the two never hand the call to each other.
  const other = mkdtempSync(join(tmpdir(), 'ana2-'))
  mkdirSync(join(other, 'bin'))
  copyFileSync(wrapper, join(other, 'bin', 'estiva-cli'))
  chmodSync(join(other, 'bin', 'estiva-cli'), 0o755)
  symlinkSync(join(other, 'bin', 'estiva-cli'), join(other, 'file'))
  const twice = spawnSync(join(dir, 'file'), ['notes.txt'], { env: { ...env, PATH: `${dir}:${other}:${process.env.PATH}` }, encoding: 'utf8', cwd: dir, timeout: 10_000 })
  check('`file <a path>` with two checkouts’ `file` on PATH still reaches the system’s file(1)', twice.status === 0 && /notes\.txt: .*text/.test(twice.stdout), `${twice.status} ${twice.signal} ${twice.stdout}${twice.stderr}`)
  const flags = via('file', '-b', 'notes.txt')
  check('`file -b <a path>` is the system’s too', flags.status === 0 && /text/.test(flags.stdout) && !flags.stdout.includes('notes.txt'), flags.stdout + flags.stderr)
  const agent = via('file', 'show', '--help')
  check('`file show --help` is the agent’s', agent.status === 0 && agent.stderr.startsWith('file show '), agent.stderr)

  const bare: NodeJS.ProcessEnv = { ...env }
  delete bare.ESTIVA_ID_CLIENT_ID
  const none = spawnSync(join(dir, 'ship'), ['issues'], { env: { ...bare, ESTIVA_AGENT_ENV: join(dir, 'none.env') }, encoding: 'utf8', cwd: dir })
  check('with no credential anywhere, one line names the missing file', none.status === 66 && none.stderr.trim() === `ship: no credential: ${join(dir, 'none.env')} is missing and ESTIVA_ID_CLIENT_ID is not set.`, none.stderr)
}

console.log(failures === 0 ? '\nAll command-name checks passed.' : `\n${failures} failed.`)
process.exit(failures === 0 ? 0 : 1)
