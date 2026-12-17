#!/bin/bash
# Starts (or resumes) a Voir night on the Linux box. Safe to run again after a crash or a kill:
# the same night picks up from Omega's journal. Usage: scripts/night.sh [--hours 6] [--limit N] [--issue KEY]
set -euo pipefail
cd "$(dirname "$0")/.."
set -a
. "$HOME/.voir.env"            # keys live on this machine only (mode 600), never in the repo
set +a
export VOIR_TARGET_DIR="${VOIR_TARGET_DIR:-$HOME/voir-work/wazo-plugind}"
export VOIR_PYTHON="${VOIR_PYTHON:-$HOME/voir-work/venv/bin/python}"
export VOIR_SITE_PACKAGES="${VOIR_SITE_PACKAGES:-$("$VOIR_PYTHON" -c "import sysconfig; print(sysconfig.get_paths()[\"purelib\"])")}"
export VOIR_HOOK_LOG="${VOIR_HOOK_LOG:-$HOME/voir-work/hook-calls.jsonl}"
# Tirion runs the attack tests too: put the target's Python first on PATH.
export PATH="$(dirname "$VOIR_PYTHON"):$HOME/.local/bin:$PATH"
exec npx tsx src/night.ts "$@"
