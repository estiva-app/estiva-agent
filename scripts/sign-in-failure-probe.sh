#!/usr/bin/env bash
# ANA-3's two Done-when legs, run against the real CLI given as "$@" (default: this checkout).
#   1. a deliberately wrong secret → one line naming the credential, no markup
#   2. Estiva ID's address answering with a proxy's 530 page → "Estiva ID did not answer (530); try again in a minute."
# Usage: scripts/sign-in-failure-probe.sh [command…]   e.g.  scripts/sign-in-failure-probe.sh ship
set -u
cmd=("$@")
[ ${#cmd[@]} -eq 0 ] && cmd=(npx tsx "$(dirname "$0")/agent.ts" ship)

port=$(( 40000 + RANDOM % 10000 ))
node -e "
require('http').createServer((q, r) => {
  r.writeHead(530, { 'content-type': 'text/html' })
  r.end('<!doctype html>\n<!--[if lt IE 7]> <html class=\"no-js\"> <![endif]-->\n<head><title>Origin is unreachable</title></head><body>error code: 1033</body>')
}).listen($port)" &
server=$!
trap 'kill $server 2>/dev/null' EXIT
sleep 0.5

# A copy of the credentials file with its secret replaced: the installed wrapper sources the file
# over the environment, so an environment override alone would not reach it.
wrong=$(mktemp)
trap 'kill $server 2>/dev/null; rm -f "$wrong"' EXIT
sed 's/^ESTIVA_ID_CLIENT_SECRET=.*/ESTIVA_ID_CLIENT_SECRET=deliberately-wrong/' "${ESTIVA_AGENT_ENV:-$HOME/.estiva-agent.env}" > "$wrong"
chmod 600 "$wrong"

echo "— wrong secret —"
env -u ESTIVA_ID_CLIENT_ID -u ESTIVA_ID_CLIENT_SECRET ESTIVA_AGENT_ENV="$wrong" ESTIVA_AGENT_ENV_FILE="$wrong" \
  "${cmd[@]}" status 42d82497 2>&1 >/dev/null; echo "exit $?"
echo "— proxy page —"
ESTIVA_ID_BASE=http://127.0.0.1:$port "${cmd[@]}" status 42d82497 2>&1 >/dev/null; echo "exit $?"

# 3. (ANA-5) Estiva ID not reachable at all: a closed port, and a name that does not resolve
#    → "Estiva ID could not be reached at <host> (<why>); check the connection or try again in a minute."
closed=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p))})")
echo "— closed port —"
ESTIVA_ID_BASE=http://127.0.0.1:$closed "${cmd[@]}" status 42d82497 2>&1 >/dev/null; echo "exit $?"
echo "— unresolvable name —"
ESTIVA_ID_BASE=https://estiva-id.invalid "${cmd[@]}" status 42d82497 2>&1 >/dev/null; echo "exit $?"
