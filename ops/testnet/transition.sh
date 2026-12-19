#!/bin/bash
# Run one operations script on the release host as a host-local systemd job, so
# it finishes even if the operator's SSH session ends. The script and the site
# configuration travel together over the SSH channel; the host checks both digests
# and its own name before it runs anything.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
usage() {
  echo "Usage: bash transition.sh SITE.json SCRIPT ACTION [binding-base64]" >&2
  echo "  qualified_indexer  preflight|stage|verify|switch|rollback|status (stage takes the binding)" >&2
  echo "  history_reader     inspect|stage|enable|remove" >&2
  echo "  market_reader      inspect|stage|remove" >&2
  echo "  perps_history      inspect|apply|isolate|markets|revert" >&2
  exit 2
}
[ $# -ge 3 ] && [ $# -le 4 ] || usage
site=$1 script=$2 action=$3 extra=${4:-}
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
else
  [ -z "$extra" ] || usage
fi
# Only names that are safe on a shell command line and in a unit name leave this machine.
values=$(python3 -I -c '
import json, re, sys
s = json.load(open(sys.argv[1]))
assert s["schema"] == "tonswap-ops-site-v1", "unknown site configuration"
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
"${ssh_cmd[@]}" "sudo -n python3 -I -B - $run_id $action $digest $site_digest $extra" <<PY
from pathlib import Path
from hashlib import sha256
import base64,os,subprocess,sys
name,action,expected,expected_site,*extra=sys.argv[1:]
raw=base64.b64decode('$payload',validate=True)
site=base64.b64decode('$site_payload',validate=True)
assert os.uname().nodename=='$nodename' and sha256(raw).hexdigest()==expected and sha256(site).hexdigest()==expected_site
os.umask(0o077)
folder=Path('/run')/name
folder.mkdir(mode=0o700)
for target,data in (('run.py',raw),('site.json',site)):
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
