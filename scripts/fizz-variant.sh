#!/usr/bin/env bash
# Generate a FizzBee variant with one defect switched on, then check it.
# The point: a spec that only ever passes proves nothing. CI asserts that the
# same spec, with a known defect reintroduced, fails.
set -euo pipefail

variant="${1:-fixed}"   # fixed | racy | naive
src="specs/fizzbee/Payment.fizz"
out="ci-out/fizzbee/${variant}.fizz"
mkdir -p "$(dirname "$out")"

case "$variant" in
  fixed) cp "$src" "$out" ;;
  # racy: drop the DB transaction, so check and write interleave
  racy)  sed 's/^    atomic func charge(p):$/    func charge(p):/' "$src" > "$out" ;;
  # naive: keep the transaction, but stop consulting the dedupe record.
  # A high initial balance is used so that "insufficient funds" cannot mask
  # the double charge (same setup as the app's crash-redelivery scenario).
  naive) sed -e 's/^IDEMPOTENT = True$/IDEMPOTENT = False/' \
             -e 's/^INITIAL_BALANCE = 100$/INITIAL_BALANCE = 1000/' "$src" > "$out" ;;
  *) echo "unknown variant: $variant" >&2; exit 2 ;;
esac

echo "== fizzbee/$variant"
./bin/fizz "$out"
