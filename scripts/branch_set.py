#!/usr/bin/env python
"""Branch-coverage guard for a mechanical refactor of agent.ts.

The failure this exists for has happened twice in this repository: a block of
code is moved by line range, and a branch that sat *between* the start and end
lines goes with it. Nothing fails — the suite is green, the build is clean — and
the only symptom is a feature that silently stops working.

So the check is a set comparison against a snapshot taken before the move:

    python scripts/branch_set.py snapshot   # before
    ...move code...
    python scripts/branch_set.py verify     # after

`missing` must be empty. `added` may be non-empty: a branch written inside a
different `if` does not match on the other side, which is a false positive of
this method rather than a real change.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCES = [
    ROOT / "src" / "agent" / "agent.ts",
    *sorted((ROOT / "src" / "agent").rglob("*.ts")),
    *sorted((ROOT / "src" / "config").rglob("*.ts")),
    *sorted((ROOT / "src" / "capability").rglob("*.ts")),
    *sorted((ROOT / "src" / "kernel").rglob("*.ts")),
]
SNAPSHOT = ROOT / "scripts" / ".branch-set.json"

# `tool === 'name'` and `tool==='name'` — the direct-route table.
TOOL_BRANCH = re.compile(r"tool\s*===\s*'([a-z_0-9]+)'")
# The same table written as a `switch`, which is how the extracted route modules
# spell it. Without this, moving a branch into `case 'name':` reads as a lost
# branch even though the route still answers.
CASE_BRANCH = re.compile(r"^\s*case '([a-z_0-9]+)':", re.M)
# Method declarations, so a lost method shows up as loudly as a lost branch.
METHOD = re.compile(r"^  (?:private |public |static |async |get |set )*([A-Za-z_][A-Za-z0-9_]*)\s*\(", re.M)


def collect() -> dict[str, list[str]]:
    patterns: dict[str, set[str]] = {}
    methods: set[str] = set()
    seen_files: list[str] = []
    for path in SOURCES:
        if not path.exists() or path.name.endswith(".test.ts"):
            continue
        text = path.read_text(encoding="utf-8")
        seen_files.append(str(path.relative_to(ROOT)))
        patterns.setdefault("tools", set()).update(TOOL_BRANCH.findall(text))
        patterns.setdefault("tools", set()).update(CASE_BRANCH.findall(text))
        if path.name == "agent.ts":
            methods.update(METHOD.findall(text))
    return {
        "tools": sorted(patterns.get("tools", set())),
        "methods": sorted(methods),
        "files": sorted(seen_files),
    }


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in {"snapshot", "verify"}:
        print(__doc__)
        return 2
    current = collect()
    if argv[1] == "snapshot":
        SNAPSHOT.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
        print(f"snapshot: {len(current['tools'])} tool branches, {len(current['methods'])} methods")
        return 0

    if not SNAPSHOT.exists():
        print("no snapshot; run `snapshot` first")
        return 2
    before = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    status = 0
    for key in ("tools", "methods"):
        a, b = set(before[key]), set(current[key])
        missing, added = sorted(a - b), sorted(b - a)
        if missing:
            status = 1
            print(f"MISSING {key}: {missing}")
        if added:
            print(f"added {key} (may be a false positive): {added}")
    if status == 0:
        print("ok: nothing lost")
    return status


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
