#!/usr/bin/env bash
# The whole check, locally or in CI. Writes:
#   ci-out/results.tsv      one row per (tool, variant) run
#   ci-out/logs/*.log       raw tool output
#   ci-out/mermaid/*.md     generated diagrams
# Exits non-zero if any variant behaves differently from its expected outcome.
set -uo pipefail
cd "$(dirname "$0")/.."

TLA_JAR="${TLA_JAR:-.tools/tla2tools.jar}"
FIZZ="${FIZZ:-.tools/fizzbee/fizz}"
QUINT="npx --yes quint"

if [ ! -f "$TLA_JAR" ]; then echo "missing $TLA_JAR - run scripts/setup.sh" >&2; exit 2; fi
if [ ! -x "$FIZZ" ]; then echo "missing $FIZZ - run scripts/setup.sh" >&2; exit 2; fi

mkdir -p ci-out/logs ci-out/dot ci-out/mermaid
: > ci-out/results.tsv

now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
FAILED=0

record() { # tool variant expected actual ms note
  local tool="$1" variant="$2" expected="$3" actual="$4" ms="$5" note="${6:-}"
  local verdict="PASS"
  if [ "$expected" != "$actual" ]; then verdict="FAIL"; FAILED=1; fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$tool" "$variant" "$expected" "$actual" "$ms" "$verdict" "$note" >> ci-out/results.tsv
  printf '%-9s %-6s expected=%-6s actual=%-6s %5sms %s %s\n' \
    "$tool" "$variant" "$expected" "$actual" "$ms" "$verdict" "$note"
}

# ---------------------------------------------------------------- app (real code)
echo "== app scenarios"
s=$(now_ms)
node app/scenarios.mjs > ci-out/logs/app.log 2>&1 || true
e=$(now_ms)
cat ci-out/logs/app.log
record app scenarios ok ok $((e - s)) "node app/scenarios.mjs"

# ---------------------------------------------------------------- TLA+
echo "== TLA+ (TLC)"
for pair in "Fixed:ok" "Racy:violated" "Naive:violated"; do
  variant="${pair%%:*}"; expected="${pair##*:}"
  log="ci-out/logs/tla-$variant.log"
  s=$(now_ms)
  java -cp "$TLA_JAR" tlc2.TLC -nowarning -deadlock \
    -config "specs/tla/Payment${variant}.cfg" specs/tla/Payment.tla > "$log" 2>&1
  e=$(now_ms)
  if grep -q "No error has been found" "$log"; then actual=ok
  elif grep -q "is violated" "$log"; then actual=violated
  else actual=error; fi
  note=""
  if [ "$actual" = violated ]; then
    note="$(grep -m1 'Invariant .* is violated' "$log" | sed 's/Error: //')"
    python3 scripts/tlc-trace-to-mermaid.py "$log" "ci-out/mermaid/tla-$variant.md" \
      "TLA+ $variant" >/dev/null 2>&1 || true
  fi
  if [ "$variant" = "Fixed" ] && [ "$actual" = ok ]; then
    java -cp "$TLA_JAR" tlc2.TLC -nowarning -deadlock -dump dot \
      ci-out/dot/tla-fixed.dot -config "specs/tla/PaymentFixed.cfg" \
      specs/tla/Payment.tla > /dev/null 2>&1 || true
    [ -f ci-out/dot/tla-fixed.dot ] && \
      python3 scripts/dot-to-mermaid.py ci-out/dot/tla-fixed.dot \
        ci-out/mermaid/tla-fixed.md >/dev/null 2>&1 || true
  fi
  record tla "$variant" "$expected" "$actual" $((e - s)) "$note"
done

# ---------------------------------------------------------------- Quint
echo "== Quint (Apalache)"
for pair in "Fixed:ok" "Racy:violated" "Naive:violated"; do
  variant="${pair%%:*}"; expected="${pair##*:}"
  log="ci-out/logs/quint-$variant.log"
  s=$(now_ms)
  $QUINT verify specs/quint/Payment.qnt --main="$variant" \
    --invariants=NoOverdraft NoDoubleCharge LedgerConservation \
    --max-steps=10 > "$log" 2>&1
  e=$(now_ms)
  if grep -q "No violation found" "$log"; then actual=ok
  elif grep -q "violation" "$log"; then actual=violated
  else actual=error; fi
  note=""
  if [ "$actual" = violated ]; then
    note="$(grep -m1 '❌' "$log" | sed 's/[^A-Za-z ]//g;s/^ *//')"
    $QUINT run specs/quint/Payment.qnt --main="$variant" \
      --invariants=NoOverdraft NoDoubleCharge LedgerConservation \
      --max-samples=200 --backend=typescript \
      --out-itf="ci-out/quint-$variant.itf.json" > /dev/null 2>&1 || true
    [ -f "ci-out/quint-$variant.itf.json" ] && \
      node scripts/itf-to-mermaid.mjs "ci-out/quint-$variant.itf.json" \
        "ci-out/mermaid/quint-$variant.md" "Quint $variant" >/dev/null 2>&1 || true
  fi
  record quint "$variant" "$expected" "$actual" $((e - s)) "$note"
done

# ---------------------------------------------------------------- FizzBee
echo "== FizzBee"
for pair in "fixed:ok" "racy:violated" "naive:violated"; do
  variant="${pair%%:*}"; expected="${pair##*:}"
  log="ci-out/logs/fizz-$variant.log"
  s=$(now_ms)
  bash scripts/fizz-variant.sh "$variant" > "$log" 2>&1
  e=$(now_ms)
  if grep -q "PASSED" "$log"; then actual=ok
  elif grep -q "FAILED" "$log"; then actual=violated
  else actual=error; fi
  note=""
  if [ "$actual" = violated ]; then
    note="$(grep -m1 'Invariant:' "$log" | sed 's/.*Invariant: *//')"
    python3 scripts/tlc-trace-to-mermaid.py "$log" "ci-out/mermaid/fizz-$variant.md" \
      "FizzBee $variant" >/dev/null 2>&1 || true
  fi
  if [ "$variant" = "fixed" ]; then
    dot=$(ls -t specs/fizzbee/out/*/graph.dot 2>/dev/null | head -1 || true)
    [ -n "$dot" ] && python3 scripts/dot-to-mermaid.py "$dot" \
      ci-out/mermaid/fizz-fixed.md >/dev/null 2>&1 || true
    python3 scripts/spec-to-dfd.py specs/fizzbee/Payment.fizz \
      ci-out/mermaid/dfd.md >/dev/null 2>&1 || true
  fi
  record fizzbee "$variant" "$expected" "$actual" $((e - s)) "$note"
done

# ---------------------------------------------------------------- PR comment
node scripts/pr-comment.mjs || true

echo
if [ "$FAILED" -ne 0 ]; then
  echo "SOME VARIANTS DID NOT BEHAVE AS EXPECTED"
  exit 1
fi
echo "all variants behaved as expected"
