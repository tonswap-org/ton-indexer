#!/bin/bash
# Run one operations script on the release host as a host-local systemd job, so
# it finishes even if the operator's SSH session ends. The script, the site
# configuration and (for qualified_indexer stage) the candidate release manifest
# travel together over the SSH channel; the host checks their digests and its own
# name before it runs anything.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
usage() {
  echo "Usage: bash transition.sh SITE.json SCRIPT ACTION [binding-base64 MANIFEST.json]" >&2
  echo "  qualified_indexer  preflight|stage|verify|switch|rollback|status (stage takes the binding and the candidate manifest)" >&2
  echo "  history_reader     inspect|stage|enable|remove" >&2
  echo "  market_reader      inspect|stage|remove" >&2
  echo "  perps_history      inspect|apply|isolate|markets|revert" >&2
  exit 2
}
[ $# -ge 3 ] && [ $# -le 5 ] || usage
site=$1 script=$2 action=$3 extra=${4:-} manifest=${5:-}
case "$script:$action" in
  qualified_indexer:preflight|qualified_indexer:stage|qualified_indexer:verify|qualified_indexer:switch|\
  qualified_indexer:rollback|qualified_indexer:status|\
  history_reader:inspect|history_reader:stage|history_reader:enable|history_reader:remove|\
  market_reader:inspect|market_reader:stage|market_reader:remove|\
  perps_history:inspect|perps_history:apply|perps_history:isolate|perps_history:markets|perps_history:revert) ;;
  *) usage;;
esac
if [ "$script:$action" = qualified_indexer:stage ]; then
  [[ "$extra" =~ ^[A-Za-z0-9+/]+=*$ ]] || { echo "stage needs the base64 ledger binding" >&2; exit 2; }
  [ -f "$manifest" ] || { echo "stage needs the candidate release manifest file" >&2; exit 2; }
else
  [ -z "$extra" ] && [ -z "$manifest" ] || usage
fi
# Only names that are safe on a shell command line and in a unit name leave this machine.
values=$(python3 -I -c '
import json, re, sys
s = json.load(open(sys.argv[1]))
assert s["schema"] == "tonswap-ops-site-v2", "unknown site configuration"
values = s["host"]["ssh"], s["host"]["nodename"], s["deployment"]
assert all(re.fullmatch("[A-Za-z0-9][A-Za-z0-9._-]*", v) for v in values), "unsafe host or deployment name"
print(*values)' "$site")
read -r host nodename deployment <<<"$values"
digest=$(shasum -a 256 "$script.py" | cut -d' ' -f1)
site_digest=$(shasum -a 256 "$site" | cut -d' ' -f1)
ssh_cmd=(ssh -o BatchMode=yes -o ServerAliveInterval=20 "$host")
run_id="tonswap-$deployment-${script//_/-}-$action-$(date -u +%Y%m%dT%H%M%SZ)-$$"
echo "Host job $run_id"
payload=$(base64 < "$script.py" | tr -d '\n')
site_payload=$(base64 < "$site" | tr -d '\n')
manifest_digest=none manifest_payload=
if [ -n "$manifest" ]; then
  manifest_digest=$(shasum -a 256 "$manifest" | cut -d' ' -f1)
  manifest_payload=$(base64 < "$manifest" | tr -d '\n')
fi
"${ssh_cmd[@]}" "sudo -n python3 -I -B - $run_id $action $digest $site_digest $manifest_digest $extra" <<PY
from pathlib import Path
from hashlib import sha256
import base64,os,subprocess,sys
name,action,expected,expected_site,expected_manifest,*extra=sys.argv[1:]
raw=base64.b64decode('$payload',validate=True)
site=base64.b64decode('$site_payload',validate=True)
manifest=None if expected_manifest=='none' else base64.b64decode('$manifest_payload',validate=True)
assert os.uname().nodename=='$nodename' and sha256(raw).hexdigest()==expected and sha256(site).hexdigest()==expected_site
assert manifest is None or sha256(manifest).hexdigest()==expected_manifest
os.umask(0o077)
folder=Path('/run')/name
folder.mkdir(mode=0o700)
files=[('run.py',raw),('site.json',site)]+([('manifest.json',manifest)] if manifest is not None else [])
if manifest is not None:
 extra.append(str(folder/'manifest.json'))
for target,data in files:
 with (folder/target).open('xb') as f:
  f.write(data)
  f.flush()
  os.fsync(f.fileno())
log=folder/'result'
log.touch(mode=0o600,exist_ok=False)
subprocess.run(['systemd-run','--quiet','--unit='+name,'--property=Type=exec',
 '--property=StandardOutput=append:'+str(log),'--property=StandardError=inherit',
 '/usr/bin/python3','-I','-B','-u',str(folder/'run.py'),str(folder/'site.json'),action,*extra],check=True)
PY
"${ssh_cmd[@]}" "sudo -n python3 -I -B - $run_id $action" <<'PY'
from pathlib import Path
import json,subprocess,sys,time
name,action=sys.argv[1:]
folder=Path('/run')/name
def active():
 return subprocess.run(['systemctl','is-active','--quiet',name]).returncode==0
with (folder/'result').open() as log:
 last=''
 while True:
  running=active()
  for line in log:
   print(line,end='',flush=True)
   last=line
  if not running:break
  time.sleep(2)
if not last or json.loads(last).get('action')!=action:raise SystemExit(1)
PY
