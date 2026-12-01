#!/usr/bin/env python3
"""Derive a component / data-flow diagram from a FizzBee spec.

This is the thing TLA+ and Quint cannot give you for free: FizzBee models the
system as named *roles* (Wallet, Queue, Worker), and inter-role calls are plain
`queue.peek()` / `wallet.charge()` statements in the role bodies.

So we can recover "who talks to whom" from the model source and render it as a
Mermaid flowchart for the PR: generated, not hand-drawn.

    python3 scripts/spec-to-dfd.py specs/fizzbee/Payment.fizz ci-out/mermaid/dfd.md
"""
import re
import sys
from pathlib import Path


def parse(text: str):
    # role -> list of body lines
    roles = {}
    current = None
    for line in text.split("\n"):
        m = re.match(r"role\s+(\w+)\s*:", line)
        if m:
            current = m.group(1)
            roles[current] = []
            continue
        if re.match(r"^(action|func|always|#)", line):
            current = None if not line.startswith("#") else current
        if current:
            roles[current].append(line)

    # variable name -> role, from the top-level Init action
    var_role = {}
    for m in re.finditer(r"^\s{4,}(\w+)\s*=\s*(\w+)\(", text, flags=re.M):
        if m.group(2) in roles:
            var_role[m.group(1)] = m.group(2)

    edges = set()
    for role, body in roles.items():
        for line in body:
            if line.strip().startswith("#"):
                continue
            for m in re.finditer(r"\b(\w+)\.(\w+)\s*\(", line):
                target = var_role.get(m.group(1))
                if target and target != role:
                    edges.add((role, target, m.group(2)))
            # self calls through self.foo() are internal, ignore
    return sorted(roles), sorted(edges)


def main(spec: str, out: str):
    roles, edges = parse(Path(spec).read_text())

    lines = ["flowchart LR"]
    for r in roles:
        lines.append(f"  {r}[{r}]")
    for caller, callee, func in edges:
        lines.append(f"  {caller} -->|{func}| {callee}")
    if not edges:
        lines.append("  note[no inter-role calls found]")

    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text("\n".join(lines) + "\n")
    print(f"{spec}: {len(roles)} roles, {len(edges)} calls -> {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
