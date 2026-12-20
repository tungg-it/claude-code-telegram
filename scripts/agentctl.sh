#!/bin/bash
# agent-tele control script for macOS (LaunchAgent, per-user).
# Usage: scripts/agentctl.sh install [--keep-awake] | uninstall | start | stop | restart | status | logs | health
set -euo pipefail

LABEL="com.agenttele.bot"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs/agent-tele"
LOG="$LOG_DIR/agent-tele.log"
DOMAIN="gui/$(id -u)"
MAX_LOG_BYTES=$((10 * 1024 * 1024))
KEEP_LOGS=5

die() { echo "✗ $*" >&2; exit 1; }
ok() { echo "✓ $*"; }

rotate_logs() {
  [ -f "$LOG" ] || return 0
  local size; size=$(stat -f%z "$LOG")
  [ "$size" -lt "$MAX_LOG_BYTES" ] && return 0
  for ((i = KEEP_LOGS - 1; i >= 1; i--)); do [ -f "$LOG.$i" ] && mv "$LOG.$i" "$LOG.$((i + 1))"; done
  mv "$LOG" "$LOG.1"
  rm -f "$LOG.$((KEEP_LOGS + 1))"
  ok "rotated log ($size bytes)"
}

preflight() {
  [ "$(uname -s)" = "Darwin" ] || die "macOS only"
  BUN="$(command -v bun || true)"; [ -n "$BUN" ] || die "bun not found in PATH (brew install oven-sh/bun/bun)"
  CLAUDE="$(command -v claude || true)"; [ -n "$CLAUDE" ] || die "claude CLI not found in PATH"
  [ -f "$REPO/.env" ] || die "missing $REPO/.env (cp .env.example .env and fill it in)"
  chmod 600 "$REPO/.env"
  "$CLAUDE" auth status 2>/dev/null | grep -q '"loggedIn": true' || die "claude is not logged in (run: claude auth login)"
  ok "bun: $BUN ($("$BUN" --version))"
  ok "claude: $CLAUDE ($("$CLAUDE" --version))"
  ok "arch: $(uname -m)"
}

write_plist() {
  local keep_awake="$1" args
  # PATH for launchd jobs is minimal; include Homebrew, ~/.local/bin and the dirs bun/claude live in.
  local path_env="$(dirname "$BUN"):$(dirname "$CLAUDE"):/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  if [ "$keep_awake" = 1 ]; then
    # caffeinate -i only holds an idle-sleep assertion while the bot runs; no system setting is changed.
    args="<string>/usr/bin/caffeinate</string><string>-i</string><string>$BUN</string><string>src/index.ts</string>"
  else
    args="<string>$BUN</string><string>src/index.ts</string>"
  fi
  mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>$args</array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$path_env</string>
    <key>CLAUDE_BIN</key><string>$CLAUDE</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>20</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" >/dev/null || die "invalid plist"
  ok "wrote $PLIST"
}

loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

cmd_start() {
  [ -f "$PLIST" ] || die "not installed (run: $0 install)"
  rotate_logs
  if loaded; then launchctl kickstart "$DOMAIN/$LABEL"; else launchctl bootstrap "$DOMAIN" "$PLIST"; fi
  ok "started"
}

cmd_stop() {
  if loaded; then launchctl bootout "$DOMAIN/$LABEL" && ok "stopped"; else echo "not running"; fi
}

cmd_status() {
  if loaded; then
    launchctl print "$DOMAIN/$LABEL" | grep -E '^\s*(state|pid|last exit code|runs)\s*=' || true
  else
    echo "not loaded"
  fi
}

cmd_health() {
  cmd_status
  local lock="${DATA_DIR:-$HOME/.agent-tele}/agent-tele.lock"
  if [ -f "$lock" ] && kill -0 "$(cat "$lock")" 2>/dev/null; then ok "single instance lock held by pid $(cat "$lock")"; else echo "⚠ no live instance lock"; fi
  local n; n=$(pgrep -f "bun src/index.ts" | wc -l | tr -d ' ')
  [ "$n" -le 1 ] && ok "$n bot process(es)" || echo "⚠ $n bot processes running (expected 1)"
  pgrep -fl "mcp__agenttele__approve" >/dev/null && echo "claude task processes: $(pgrep -f mcp__agenttele__approve | wc -l | tr -d ' ')" || ok "no claude task processes"
  [ -f "$LOG" ] && { echo "--- last errors ---"; grep -E '"level":"(error|fatal)"' "$LOG" | tail -5 || true; }
}

case "${1:-}" in
  install)
    preflight
    write_plist "$([ "${2:-}" = "--keep-awake" ] && echo 1 || echo 0)"
    cmd_stop >/dev/null 2>&1 || true
    cmd_start
    echo "Logs: $LOG"
    ;;
  uninstall) cmd_stop || true; rm -f "$PLIST"; ok "removed LaunchAgent (logs, data and MongoDB untouched)";;
  start) cmd_start;;
  stop) cmd_stop;;
  restart) cmd_stop || true; sleep 1; cmd_start;;
  status) cmd_status;;
  logs) tail -n 100 -f "$LOG";;
  health) cmd_health;;
  *) echo "Usage: $0 install [--keep-awake] | uninstall | start | stop | restart | status | logs | health"; exit 1;;
esac
