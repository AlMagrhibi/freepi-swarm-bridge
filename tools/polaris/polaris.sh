#!/usr/bin/env bash
# polaris — one entrypoint for the POLARIS runtime.
#   polaris start|stop|status|verify|doctor|backup
# Never kills processes, never duplicates sessions, never reads credentials.
set -uo pipefail
P="${POLARIS_ROOT:-/home/km/polaris}"
SESSION="${POLARIS_TMUX:-polaris}"
WORKERS=(w1 w2 w3 w4)
FAIL=0
say() { printf '%s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; FAIL=1; }

jq_get() { python3 -c "import json,sys;d=json.load(open(sys.argv[1]));v=d.get(sys.argv[2],'');print(v)" "$1" "$2" 2>/dev/null; }

pid_of() {
  local want="$1" pid
  for pid in $(pgrep -f "free-pi-cli" 2>/dev/null); do
    if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$want" ]; then echo "$pid"; return 0; fi
  done
  return 1
}

cmd_status() {
  printf '%-3s %-8s %-38s %-8s %-10s %-7s %-6s\n' W PID SESSION BRIDGE READINESS ALLOWED TICKS
  for w in "${WORKERS[@]}"; do
    local pid sid ver ready allowed ticks
    pid=$(pid_of "$P/$w/work")
    if [ -z "$pid" ]; then
      printf '%-3s %-8s %-38s %-8s %-10s %-7s %-6s\n' "$w" "-" "-" "-" absent "-" "-"
      continue
    fi
    sid=$(jq_get "$P/$w/ctl/bridge-loaded.json" session_id)
    ver=$(jq_get "$P/$w/ctl/bridge-loaded.json" bridge_version)
    ready=$(jq_get "$P/$w/ctl/model-sync.json" provider_readiness)
    allowed=$(jq_get "$P/$w/ctl/model-sync.json" tasks_allowed)
    ticks=$(jq_get "$P/$w/ctl/poller-telemetry.json" poller_tick_count)
    printf '%-3s %-8s %-38s %-8s %-10s %-7s %-6s\n' "$w" "$pid" "${sid:--}" "${ver:--}" "${ready:--}" "${allowed:--}" "${ticks:--}"
  done
}

cmd_verify() {
  printf '%-3s %-8s %-18s %-12s %-7s %-7s %-7s\n' W PID BRIDGE ROLE READY ALLOWED POLLER
  for w in "${WORKERS[@]}"; do
    local pid ver role ready allowed poller want
    pid=$(pid_of "$P/$w/work")
    if [ -z "$pid" ]; then bad "$w process absent"; continue; fi
    ver=$(jq_get "$P/$w/ctl/bridge-loaded.json" bridge_version)
    role=$(jq_get "$P/$w/ctl/bridge-loaded.json" role)
    ready=$(jq_get "$P/$w/ctl/model-sync.json" provider_readiness)
    allowed=$(jq_get "$P/$w/ctl/model-sync.json" tasks_allowed)
    poller=$(jq_get "$P/$w/ctl/poller-telemetry.json" poller_running)
    printf '%-3s %-8s %-18s %-12s %-7s %-7s %-7s\n' "$w" "$pid" "$ver" "$role" "$ready" "$allowed" "$poller"
    want=EXECUTOR; [ "$w" = "w1" ] && want=TEAM_LEADER
    [ "$ver" = "p0.4.1" ] || bad "$w bridge is $ver"
    [ "$role" = "$want" ] || bad "$w role is $role"
    [ "$ready" = "ready" ] || bad "$w provider readiness $ready"
    case "$allowed" in True|true) ;; *) bad "$w tasks_allowed $allowed";; esac
    case "$poller" in True|true) ;; *) bad "$w poller not running";; esac
    # A leader that has never executed a task has no journal file yet — that is correct, not a
    # failure. What must hold is that the journal path is writable, and for a worker that has
    # executed work the file must exist and be readable.
    if [ -f "$P/$w/ctl/journal.ndjson" ]; then
      [ -r "$P/$w/ctl/journal.ndjson" ] || bad "$w journal unreadable"
    elif [ "$w" = "w1" ] && [ ! -d "$P/$w/ctl/inbox" ]; then
      bad "$w ctl layout missing"
    else
      [ -w "$P/$w/ctl" ] || bad "$w journal path not writable"
    fi
  done
  local pending
  pending=$(find "$P"/w*/ctl/inbox -name '*.json' 2>/dev/null | wc -l)
  say "  inbox pending: $pending"
  [ $FAIL -eq 0 ] && say "POLARIS_VERIFY: PASS" || say "POLARIS_VERIFY: FAIL"
  return $FAIL
}

cmd_start() {
  tmux has-session -t "$SESSION" 2>/dev/null || tmux new-session -d -s "$SESSION" -n w1 -c "$P/w1/work" "bash -l"
  for w in "${WORKERS[@]}"; do
    tmux list-windows -t "$SESSION" -F '#{window_name}' | grep -qx "$w" || \
      tmux new-window -t "$SESSION" -n "$w" -c "$P/$w/work" "bash -l"
    if pid=$(pid_of "$P/$w/work"); then say "  $w already running (pid $pid)"; continue; fi
    tmux send-keys -t "$SESSION:$w" "cd $P/$w/work && npx --yes free-pi-cli@latest" Enter
    say "  $w started"
  done
  say "waiting for bridge load..."
  local i n
  for i in $(seq 1 30); do
    n=0
    for w in "${WORKERS[@]}"; do [ -f "$P/$w/ctl/bridge-loaded.json" ] && n=$((n+1)); done
    [ "$n" -eq 4 ] && break
    sleep 3
  done
  cmd_status
}

cmd_stop() {
  for w in "${WORKERS[@]}"; do
    if pid_of "$P/$w/work" >/dev/null; then
      tmux send-keys -t "$SESSION:$w" "/quit" Enter; say "  $w: /quit sent"
    else
      say "  $w: not running"
    fi
  done
  sleep 5
  for w in "${WORKERS[@]}"; do
    if pid_of "$P/$w/work" >/dev/null; then bad "$w did not exit (refusing to kill; investigate)"; fi
  done
  return $FAIL
}

cmd_doctor() {
  cmd_verify >/dev/null 2>&1 || FAIL=1
  say "--- environment ---"
  say "  root: $P ($(du -sh "$P" 2>/dev/null | cut -f1))"
  say "  runtime version: $(grep -h 'UNIFIED_VERSION = ' "$P/runtime/extension-unified.ts" 2>/dev/null | cut -d'"' -f2)"
  if [ -f "$P/runtime/MANIFEST.sha256" ]; then
    if (cd "$P/runtime" && sha256sum -c MANIFEST.sha256 --quiet); then say "  manifest: OK"; else bad "manifest mismatch"; fi
  else
    bad "manifest missing"
  fi
  say "  stale /tmp refs in config: $(grep -rl 'freepi-swarm-p0' "$P/config" 2>/dev/null | wc -l)"
  say "  journal lines: $(cat "$P"/w*/ctl/journal.ndjson 2>/dev/null | wc -l)"
  say "  root perms: $(stat -c '%a' "$P")"
  [ "$(stat -c '%a' "$P")" = "700" ] || bad "root permissions are $(stat -c '%a' "$P")"
  [ $FAIL -eq 0 ] && say "POLARIS_DOCTOR: PASS" || say "POLARIS_DOCTOR: FAIL"
  return $FAIL
}

cmd_backup() {
  local stamp dir
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  dir="$P/backups/$stamp"
  mkdir -p "$dir"
  # Worker count is a property of the team, not of this script: globbing keeps a 3- or 6-member
  # team restorable instead of silently producing a partial archive.
  local dirs=()
  for d in "$P"/w*/ctl; do [ -d "$d" ] && dirs+=("${d#"$P"/}"); done
  [ ${#dirs[@]} -gt 0 ] || { say "backup: no worker ctl dirs under $P"; return 1; }
  if ! tar -czf "$dir/state-$stamp.tar.gz" -C "$P" config "${dirs[@]}"; then
    say "backup: archive failed"; return 1
  fi
  (cd "$dir" && sha256sum "state-$stamp.tar.gz" > SHA256SUMS)
  cp "$P/config/team.json" "$dir/team.json"
  say "backup: $dir ($(du -sh "$dir" | cut -f1))"
  ls -1 "$P/backups" | tail -3
}

case "${1:-status}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  verify) cmd_verify ;;
  doctor) cmd_doctor ;;
  backup) cmd_backup ;;
  *) echo "usage: polaris {start|stop|status|verify|doctor|backup}"; exit 2 ;;
esac
