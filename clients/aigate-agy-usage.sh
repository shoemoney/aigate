#!/usr/bin/env bash
# Push Google Antigravity quota to aigate. Runs the `agy` binary itself (`agy usage`) in a
# private HOME that holds that account's login, and posts ONLY the printed numbers.
# aigate and this script never call a Google endpoint and never read the login token.
#   AGY_ACCOUNT  row name on the dashboard      (default antigravity-jeremy68508)
#   AGY_LABEL    shown under the name           (default jeremy68508@gmail.com)
#   AGY_PLAN     shown as a badge               (default "AI Ultra")
#   AGY_HOME     private HOME with .gemini/antigravity-cli/...   AGY_BIN  path to agy
set -euo pipefail
. "${AIGATE_ENV:-$HOME/.claude/aigate/env}"
: "${AIGATE_URL:?}" "${AIGATE_TOKEN:?}"
acct="${AGY_ACCOUNT:-antigravity-jeremy68508}"
export AGY_ACCOUNT_NAME="$acct" AGY_LABEL_TEXT="${AGY_LABEL:-jeremy68508@gmail.com}" AGY_PLAN_TEXT="${AGY_PLAN:-AI Ultra}"
home="${AGY_HOME:-$HOME/.local/share/squad-seats/agy-home-jeremy68508}"
bin="${AGY_BIN:-$HOME/.local/share/squad-seats/agy-candidate/agy}"
hdr="$(mktemp)"; trap 'rm -f "$hdr"' EXIT; chmod 600 "$hdr"
printf 'Authorization: Bearer %s\n' "$AIGATE_TOKEN" >"$hdr"
# agy only reads its file-stored login when it thinks it is in an SSH session (no desktop keyring);
# a systemd timer has neither, so say so explicitly.
export SSH_CONNECTION="${SSH_CONNECTION:-127.0.0.1 0 127.0.0.1 22}"
out="$(HOME="$home" timeout 90 "$bin" usage)"
payload="$(printf '%s\n' "$out" | python3 -c '
import sys, os, json
rows = []
for line in sys.stdin:
    f = line.rstrip("\n").split("\t")
    if len(f) < 3 or not f[2].endswith("%"): continue
    w = {"weekly": "weekly", "five hour": "five_hour"}.get(f[1].lower().replace(" limit remaining", ""))
    if not w: continue
    rows.append({"group": f[0], "window": w, "remaining_pct": float(f[2][:-1]), "resets_at": f[3] if len(f) > 3 and f[3] else None})
if not rows: sys.exit("agy usage printed no quota rows")
print(json.dumps({"account": os.environ["AGY_ACCOUNT_NAME"], "label": os.environ["AGY_LABEL_TEXT"], "plan": os.environ["AGY_PLAN_TEXT"], "windows": rows}))')"
printf '%s' "$payload" | curl -fsS -m20 -X POST -H "@$hdr" -H 'content-type: application/json' --data-binary @- "$AIGATE_URL/api/antigravity/usage"; echo
