#!/usr/bin/env python3
"""Convert a TLC or FizzBee Graphviz .dot state graph into a Mermaid flowchart.

Reality check baked in: a model checker's raw graph is every reachable *state*,
not a data-flow diagram. Small specs render nicely; big ones turn into hairballs.
So we project each node down to a few key fields, drop unlabelled nodes, and cap
the node count, saying so explicitly when we truncate.
"""
import re
import sys
from pathlib import Path

MAX_NODES = 16
PREFERRED = ["balance", "debits", "queue", "pending", "processed", "counts", "pc"]


def unescape(s: str) -> str:
    return (
        s.replace("\\\\", "\x00")
        .replace("\\n", "\n")
        .replace('\\"', '"')
        .replace("\x00", "\\")
    )


def compact(label: str) -> str:
    label = unescape(label)

    # FizzBee style:  Wallet#0: fields(balance = 100, counts = {1: 1}, ...)
    role_fields = re.findall(r"(\w+)#\d+: fields\((.*?)\)", label)
    if role_fields:
        parts = []
        for role, inner in role_fields:
            kv = dict(re.findall(r"(\w+)\s*=\s*([^,]+)", inner))
            picked = [f"{k}={kv[k].strip()}" for k in PREFERRED if k in kv]
            if picked:
                parts.append(f"{role}: " + ", ".join(picked))
        if parts:
            return " | ".join(parts)

    found = {}
    for line in label.split("\n"):
        m = re.search(r"(?:^|/\\)\s*([A-Za-z_][\w.]*)\s*=\s*(.+?)\s*$", line.strip())
        if m:
            found[m.group(1)] = m.group(2).strip().rstrip(",")
    parts = [f"{k}={found[k]}" for k in PREFERRED if k in found]
    if not parts:
        parts = [f"{k}={v}" for k, v in list(found.items())[:3]]
    return ", ".join(parts)


def parse_dot(text: str):
    nodes, edges = {}, []
    for m in re.finditer(r'"?([\w\-]+)"?\s*\[label="((?:[^"\\]|\\.)*)"', text):
        nodes[m.group(1)] = unescape(m.group(2))
    for m in re.finditer(
        r'"?([\w\-]+)"?\s*->\s*"?([\w\-]+)"?\s*\[label="((?:[^"\\]|\\.)*)"', text
    ):
        edges.append((m.group(1), m.group(2), unescape(m.group(3))))
    return nodes, edges


def main(path: str, out: str):
    text = Path(path).read_text()
    nodes, edges = parse_dot(text)

    # Group states that look identical once projected: a model checker explores
    # many states that differ only in detail we hid, and 16 boxes saying the
    # same thing help nobody.
    label_of = {}
    for n, v in nodes.items():
        c = compact(v)
        if c:
            label_of[n] = c

    groups = {}
    for n, lbl in label_of.items():
        groups.setdefault(lbl, []).append(n)

    used = [a for a, _, _ in edges] + [b for _, b, _ in edges]
    ordered_labels = []
    seen_lbl = set()
    for n in used:
        lbl = label_of.get(n)
        if lbl and lbl not in seen_lbl:
            seen_lbl.add(lbl)
            ordered_labels.append(lbl)

    keep_labels = ordered_labels[:MAX_NODES]
    ids = {lbl: f"s{i}" for i, lbl in enumerate(keep_labels)}

    lines = ["flowchart LR"]
    for lbl in keep_labels:
        text_lbl = lbl.replace('"', "'")[:110]
        lines.append(f'  {ids[lbl]}["{text_lbl}"]')

    seen = set()
    for a, b, lbl in edges:
        la, lb = label_of.get(a), label_of.get(b)
        if la not in ids or lb not in ids or la == lb:
            continue
        key = (la, lb, lbl)
        if key in seen:
            continue
        seen.add(key)
        short = re.sub(r"\[.*?\]", "", unescape(lbl))[:32].replace('"', "'")
        lines.append(f'  {ids[la]} -->|"{short}"| {ids[lb]}')

    if len(ordered_labels) > MAX_NODES:
        lines.insert(
            1,
            f'  note["{len(ordered_labels)} distinct projected states - showing {MAX_NODES}"]',
        )

    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text("\n".join(lines) + "\n")
    print(f"{path}: {len(label_of)} states, {len(ordered_labels)} distinct -> {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
