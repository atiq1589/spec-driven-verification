#!/usr/bin/env python3
"""Turn a TLC counterexample (its stdout/stderr trace text) into a Mermaid
sequence diagram, which is the diagram a reviewer actually needs on a failing PR.

TLC prints:

    State 1: <Initial predicate>
    /\\ balance = 100
    State 2: <Pick(1) line 60, col 1 to ...>

We keep a few fields per state so the progression is readable.
"""
import re
import sys
from pathlib import Path

KEEP = ["balance", "debits", "processed", "queue", "pc", "count"]
LIMIT = 14


def main(src: str, out: str, title: str = "Counterexample"):
    text = Path(src).read_text()
    blocks = re.split(r"^State (\d+): <(.*?)>$", text, flags=re.M)
    steps = []
    for i in range(1, len(blocks), 3):
        num, head, body = blocks[i], blocks[i + 1], blocks[i + 2]
        if "Initial predicate" in head:
            action = "Init"
        else:
            m = re.match(r"([A-Za-z_][\w]*)", head.strip())
            action = m.group(1) if m else "Step"
        fields = {}
        for line in body.split("\n"):
            m = re.search(r"/\\\s*(\w+)\s*=\s*(.+)$", line.strip())
            if m:
                fields[m.group(1)] = m.group(2).strip()
        note = ", ".join(f"{k}={fields[k]}" for k in KEEP if k in fields)
        # mermaid treats < and > specially inside notes
        note = note.replace("<<", "[").replace(">>", "]")
        steps.append((num, action, note))
        if len(steps) >= LIMIT:
            break

    lines = ["sequenceDiagram", "  participant M as Model", "  participant S as State"]
    lines.append(f"  Note over M,S: {title}")
    first = steps[0][2] if steps else ""
    lines.append(f"  M->>S: Init")
    if first:
        lines.append(f"  Note right of S: {first}")
    for num, action, note in steps[1:]:
        lines.append(f"  M->>S: {action}")
        if note:
            lines.append(f"  Note right of S: {note}")

    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text("\n".join(lines) + "\n")
    print(f"{src}: {len(steps)} states -> {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "Counterexample")
