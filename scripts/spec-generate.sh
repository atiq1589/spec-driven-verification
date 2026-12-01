#!/usr/bin/env bash
# Asks GitHub Copilot CLI to write a Quint spec for the PR diff, then checks it.
#
#   SPEC_WORK            work directory (default .spec-out)
#   COPILOT_MODEL        model to use (default gpt-6-luna)
#   MAX_ATTEMPTS         how many Copilot attempts before giving up (default 3)
#   COPILOT_BIN          the Copilot CLI (default copilot)
#
# Requires $SPEC_WORK/instructions.md and $SPEC_WORK/diff.patch. Exits with the checker's last
# exit code: 0 all good, 1 Pass violated an invariant, 2 the spec is invalid or too weak.
set -euo pipefail

SPEC_WORK="${SPEC_WORK:-.spec-out}"
COPILOT_MODEL="${COPILOT_MODEL:-gpt-6-luna}"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-3}"
COPILOT_BIN="${COPILOT_BIN:-copilot}"

export COPILOT_MODEL

if [ ! -f "$SPEC_WORK/instructions.md" ]; then
  echo "spec-generate: $SPEC_WORK/instructions.md is missing; copy .spec/instructions.md there first" >&2
  exit 2
fi
if [ ! -f "$SPEC_WORK/diff.patch" ]; then
  echo "spec-generate: $SPEC_WORK/diff.patch is missing; write the PR diff there first" >&2
  exit 2
fi

mkdir -p "$SPEC_WORK"

prompt_base="Follow the instructions in $SPEC_WORK/instructions.md exactly. The PR diff is $SPEC_WORK/diff.patch. Write $SPEC_WORK/Spec.qnt and $SPEC_WORK/manifest.json."

rc=2
attempt=0

while [ "$attempt" -lt "$MAX_ATTEMPTS" ]; do
  attempt=$((attempt + 1))
  echo "spec-generate: attempt $attempt of $MAX_ATTEMPTS (model $COPILOT_MODEL)"

  prompt="$prompt_base"
  if [ "$attempt" -gt 1 ] && [ -s "$SPEC_WORK/feedback.txt" ]; then
    prompt="$prompt_base

The previous attempt failed. Fix these problems:
$(cat "$SPEC_WORK/feedback.txt")"
  fi

  log="$SPEC_WORK/copilot-attempt-$attempt.log"
  copilot_rc=0
  set +e
  COPILOT_AUTO_UPDATE=false "$COPILOT_BIN" -p "$prompt" -s \
    --model="$COPILOT_MODEL" \
    --no-ask-user \
    --allow-tool=write \
    --allow-tool='shell(npx:*)' \
    --allow-tool='shell(git diff:*)' \
    --allow-tool='shell(cat:*)' \
    --allow-tool='shell(ls:*)' 2>&1 | tee "$log"
  copilot_rc=${PIPESTATUS[0]}
  set -e
  if [ "$copilot_rc" -ne 0 ]; then
    echo "spec-generate: Copilot CLI exited $copilot_rc on attempt $attempt (see $log)" >&2
  fi

  rc=0
  node scripts/spec-check.mjs || rc=$?
  echo "spec-generate: checker exited $rc on attempt $attempt"

  if [ "$rc" -ne 2 ]; then
    break
  fi
done

echo "$attempt" > "$SPEC_WORK/attempts"
echo "spec-generate: done after $attempt attempt(s) with exit code $rc"
exit "$rc"
