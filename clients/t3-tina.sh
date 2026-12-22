#!/usr/bin/env bash
# T3 Code "Tina" instance -> opencode -> aigate (tina:Tina) -> oMLX on wick. Same file on every box.
# Isolated config dir and no Claude Code skills or prompts: the normal opencode setup sends a
# ~148K-token first prompt, which takes minutes to read on a local model.
set -u
for c in "${OPENCODE_BIN:-}" /opt/homebrew/bin/opencode "$HOME/.opencode/bin/opencode" /usr/local/bin/opencode "$HOME/.local/bin/opencode"; do
  [ -n "$c" ] && [ -x "$c" ] && REAL="$c" && break
done
[ -n "${REAL:-}" ] || { echo "t3-tina: no opencode binary found" >&2; exit 127; }
ENV_FILE="${AIGATE_ENV_FILE:-$HOME/.claude/aigate/env}"
[ -r "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
[ -n "${AIGATE_URL:-}" ] && [ -n "${AIGATE_TOKEN:-}" ] || { echo "t3-tina: AIGATE_URL and AIGATE_TOKEN are not set in $ENV_FILE" >&2; exit 1; }
# macOS blocks programs started by T3 from the local network until someone allows them on screen, so
# the Macs reach aigate (bee1) over Tailscale.
[ "$(uname)" = Darwin ] && AIGATE_URL="${TINA_AIGATE_URL:-http://100.75.29.101:20200}"
# t3-tina-slim.py cuts T3's ~30K tokens of tool text, which take minutes to read. It follows this process.
# dev1 has the same thing as a service (tina-proxy) and names it in the base-url file.
SLIM="$HOME/.claude/aigate/t3-tina-slim.py"
if [ -r "$HOME/.config/t3-tina/base-url" ]; then
  TINA_BASE_URL="$(cat "$HOME/.config/t3-tina/base-url")"
elif [ -r "$SLIM" ] && command -v python3 >/dev/null; then
  exec 9< <(exec python3 -I "$SLIM" "${AIGATE_URL%/}" $$ </dev/null 2>/dev/null)
  read -r -t 10 PORT <&9 && TINA_BASE_URL="http://127.0.0.1:$PORT/v1"
  exec 9<&-
fi
export TINA_BASE_URL="${TINA_BASE_URL:-${AIGATE_URL%/}/v1}"
export XDG_CONFIG_HOME="$HOME/.config/t3-tina"
export OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_EXTERNAL_SKILLS=1 OPENCODE_DISABLE_AUTOUPDATE=1
exec "$REAL" "$@"
