#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
server_pid=''
server_log=''
owned_lock=''
cleanup() {
  if [[ -n "$server_pid" ]]; then kill "$server_pid" 2>/dev/null || true; fi
  if [[ -n "$server_log" ]]; then rm -f "$server_log"; fi
  if [[ -n "$owned_lock" ]]; then rmdir "$owned_lock"; fi
}
trap cleanup EXIT

if [[ ! -r .env.e2e.local || ! -r .env.local ]]; then
  echo 'Configuração e credenciais da fixture de homologação não encontradas.' >&2
  exit 2
fi
if ! curl --fail --silent --max-time 4 http://127.0.0.1:5187/app/ >/dev/null; then
  server_log="$(mktemp -t eed-financial-e2e)"
  node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5187 --strictPort >"$server_log" 2>&1 &
  server_pid="$!"
  ready=false
  for (( poll=0; poll<25; poll++ )); do
    if curl --fail --silent --max-time 1 http://127.0.0.1:5187/app/ >/dev/null; then ready=true; break; fi
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    sleep 0.4
  done
  if [[ "$ready" != true ]]; then
    if rg -qi 'listen EPERM|operation not permitted' "$server_log"; then
      echo 'O Vite falhou em abrir o loopback (listen EPERM). Execute no Terminal normal do Mac.' >&2
    else
      echo 'O Vite não iniciou na porta 5187. Confira o processo da porta e as dependências locais.' >&2
    fi
    exit 2
  fi
fi
runtime=node_modules/.evento-e2e
if [[ ! -d "$runtime/node_modules/playwright" ]]; then
  npm install --prefix "$runtime" --no-package-lock --no-audit --no-fund playwright@1.56.1
fi
if [[ ! -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' ]]; then
  "$runtime/node_modules/.bin/playwright" install chromium
fi
runs=1
if [[ "${1:-}" == '--twice' && "$#" -eq 1 ]]; then
  runs=2
elif [[ "$#" -ne 0 ]]; then
  echo 'Único argumento opcional: --twice' >&2
  exit 2
fi
lock="$runtime/.run-lock"
if ! mkdir "$lock" 2>/dev/null; then
  echo 'Já existe uma execução ativa desta fixture. Encerre-a antes de repetir.' >&2
  exit 2
fi
owned_lock="$lock"
for (( run=1; run<=runs; run++ )); do
  node scripts/financial-e2e.mjs
done
