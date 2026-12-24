#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ $# != 2 || ! -f "$1/pause.sql" || ! -f "$1/pause-status.sql" ]]; then
  echo 'Uso: bash scripts/run-v1-homologation.sh <pasta janela> <pasta de evidências>' >&2
  exit 2
fi
export EED_QA_WINDOW
EED_QA_WINDOW="$(cd "$1" && pwd)"
mkdir -p "$2"
export EED_QA_RESULTS
EED_QA_RESULTS="$(cd "$2" && pwd)"
if [[ -e "$EED_QA_RESULTS/resultado.json" ]]; then
  echo 'Indique uma pasta de evidências que ainda não tenha uma execução.' >&2
  exit 2
fi
docker --context colima info >/dev/null
if [[ ! -d node_modules/.evento-e2e/node_modules/playwright ]]; then
  npm install --prefix node_modules/.evento-e2e --no-package-lock --no-audit --no-fund playwright@1.56.1
fi
run_dir="$(mktemp -d /private/tmp/eed-v1-qa.XXXXXXXX)"
tag="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(3).toString("hex"))')"
project_id="evento-v1-qa-$tag"
export EED_QA_CONTAINER="supabase_db_$project_id"
export SUPABASE_HOME="$run_dir/cli" DO_NOT_TRACK=1
export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
mkdir -p "$SUPABASE_HOME" "$run_dir/supabase"
preview_pid=''
cleanup() {
  if [[ -n "$preview_pid" ]]; then kill "$preview_pid" 2>/dev/null || true; fi
  supabase stop --workdir "$run_dir" --project-id "$project_id" --no-backup >"$run_dir/stop.log" 2>&1 || true
  rm -f "$run_dir/status.env" "$run_dir/start.log"
}
trap cleanup EXIT
cat > "$run_dir/supabase/config.jsonc" <<CONFIG
{
  "project_id":"$project_id",
  "api":{"enabled":true,"port":55431},
  "db":{"port":55432,"shadow_port":55430,"major_version":17,"seed":{"enabled":false}},
  "local_smtp":{"enabled":true,"port":55434},
  "auth":{"enabled":true,"site_url":"http://127.0.0.1:5517",
    "additional_redirect_urls":["http://127.0.0.1:5517/**"],
    "email":{"enable_confirmations":true,"max_frequency":"1s"}}
}
CONFIG
supabase start --workdir "$run_dir" -x studio,realtime,imgproxy,postgres-meta,edge-runtime,logflare,vector,supavisor >"$run_dir/start.log" 2>&1
export EED_QA_STATUS="$run_dir/status.env"
node --input-type=module - "$run_dir/start.log" "$EED_QA_STATUS" <<'JS'
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
const lines=readFileSync(process.argv[2],'utf8').split('\n');
const state=JSON.parse(lines.find(line=>line.startsWith('{"DB_URL":')));
assert.equal(state.API_URL,'http://127.0.0.1:55431');
assert.ok(state.PUBLISHABLE_KEY?.startsWith('sb_publishable_'));
const keys=['API_URL','PUBLISHABLE_KEY','SERVICE_ROLE_KEY','SECRET_KEY'];
writeFileSync(process.argv[3],keys.filter(key=>state[key]).map(key=>key+'="'+state[key]+'"').join('\n')+'\n',{mode:0o600});
JS
VITE_SUPABASE_URL=http://127.0.0.1:55431
VITE_SUPABASE_PUBLISHABLE_KEY="$(sed -n 's/^PUBLISHABLE_KEY="\(.*\)"$/\1/p' "$EED_QA_STATUS")"
export VITE_SUPABASE_URL VITE_SUPABASE_PUBLISHABLE_KEY
node_modules/.bin/tsc --noEmit
if [[ -n "${EED_REFERENCE_ZIP:-}" ]]; then
  python3 - "$EED_REFERENCE_ZIP" "$run_dir/dist" <<'PYREF'
from pathlib import Path
from zipfile import ZipFile
import os
import re
import sys
target=Path(sys.argv[2])
with ZipFile(sys.argv[1]) as package:
    package.extractall(target)
changes=0
for asset in target.glob("assets/*.js"):
    source=asset.read_bytes()
    if b"https://blajaohsgebshqccnrcd.supabase.co" not in source:
        continue
    source=source.replace(b"https://blajaohsgebshqccnrcd.supabase.co",os.environ["VITE_SUPABASE_URL"].encode())
    source,count=re.subn(rb"sb_publishable_[A-Za-z0-9_-]{15,}",os.environ["VITE_SUPABASE_PUBLISHABLE_KEY"].encode(),source)
    assert count==1
    asset.write_bytes(source)
    changes+=1
assert changes==1
PYREF
else
  node_modules/.bin/vite build --configLoader runner --mode homologacao --outDir "$run_dir/dist" --emptyOutDir
fi
node_modules/.bin/vite preview --configLoader runner --host 127.0.0.1 --port 5517 --strictPort --mode homologacao \
  --outDir "$run_dir/dist" >"$run_dir/preview.log" 2>&1 &
preview_pid=$!
for ((poll=0; poll<30; poll++)); do
  if curl -fsS http://127.0.0.1:5517/app/ -o /dev/null 2>/dev/null; then break; fi
  kill -0 "$preview_pid"
  sleep 0.5
done
curl -fsS http://127.0.0.1:5517/app/ -o /dev/null
npm run test:e2e
