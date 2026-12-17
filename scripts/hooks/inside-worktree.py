#!/usr/bin/env python3
"""Tirion PreToolUse hook: refuse a search or listing that reaches outside the worktree.

Tirion's own permission layer would turn such a call into a question, and an unattended run
that has to ask a question ends. Refusing it here (exit 2, reason on stderr) instead lets Tirion
read the refusal and carry on with another approach.
"""
import json
import os
import sys

payload = json.load(sys.stdin)
cwd = os.path.realpath(payload.get("cwd") or os.getcwd())
args = payload.get("tool_input") or {}

log = os.environ.get("VOIR_HOOK_LOG")
if log:
    with open(log, "a") as f:
        f.write(json.dumps({"tool_input": args, "cwd": cwd, "event": payload.get("hook_event_name")}) + "\n")

# Keys whose values are search text, not locations.
TEXT_KEYS = {"pattern", "query", "regex", "text", "search", "needle", "content"}


def looks_like_path(s: str) -> bool:
    return s.startswith(("/", "~", "..")) or s in (".", "./")


def locations(obj, key=None):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from locations(v, k)
    elif isinstance(obj, list):
        for v in obj:
            yield from locations(v, key)
    elif isinstance(obj, str):
        if key in TEXT_KEYS:
            # A glob pattern is a location; a grep pattern is text. Only an absolute or parent-relative
            # glob pattern can point elsewhere.
            if key == "pattern" and "*" in obj and obj.startswith(("/", "~", "..")):
                yield obj.split("*")[0] or "/"
        elif looks_like_path(obj):
            yield obj


for raw in locations(args):
    target = os.path.realpath(os.path.join(cwd, os.path.expanduser(raw)))
    if target != cwd and not target.startswith(cwd + os.sep):
        sys.stderr.write(
            f"Voir: searching or listing outside this repository is not allowed in an unattended run ({raw}). "
            "Read a library file by its exact path instead, or search inside the repository.\n"
        )
        sys.exit(2)
sys.exit(0)
