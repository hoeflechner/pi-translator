#!/usr/bin/env bash
# Phase C soak supervisor: launch ab batches until BOTH arms have >= TARGET
# formulate calls, or the Sunday-18:00-UTC deadline. One soak/<utc>/ per batch.
# Detached via setsid; writes supervisor.log + a DONE marker. Never touches git.
set -u
cd /home/atw11em8/git/.wt/pi-translator--translator-hardening
export PATH=$HOME/.local/opt/node-v22.23.4-linux-x64/bin:$HOME/.local/bin:$PATH
export PT_BIN=$HOME/.local/bin/pi PT_REPEATS=10
TARGET=${TARGET:-300}
DEADLINE_EPOCH=${DEADLINE_EPOCH:-$(( $(date -u +%s) + 18*3600 ))}  # cap: +18h
ARMS=qwen,gemma

formulate_calls() {  # count across all soak/*/arm.jsonl — EXCEPT soak/concat/, which is a
  local arm=$1 n=0   # derived copy of earlier batches: counting it makes a re-run "reach
  for f in soak/*/"$arm".jsonl; do
    case "$f" in soak/concat/*) continue ;; esac   # TARGET" on iteration one and write a false SOAK-DONE
    [ -e "$f" ] || continue
    c=$(grep -c '"mode":"formulate"' "$f" 2>/dev/null || true)
    n=$(( n + ${c:-0} ))
  done
  echo "$n"
}

while :; do
  q=$(formulate_calls qwen); g=$(formulate_calls gemma)
  echo "$(date -u +%FT%TZ) qwen=$q gemma=$g target=$TARGET"
  if [ "$q" -ge "$TARGET" ] && [ "$g" -ge "$TARGET" ]; then
    echo "$(date -u +%FT%TZ) TARGET REACHED" > soak/SOAK-DONE
    break
  fi
  if [ "$(date -u +%s)" -ge "$DEADLINE_EPOCH" ]; then
    echo "$(date -u +%FT%TZ) DEADLINE (qwen=$q gemma=$g)" > soak/SOAK-DONE
    break
  fi
  STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
  mkdir -p "soak/$STAMP"
  echo "$STAMP" > /tmp/pt-phaseb/current-batch
  node scripts/ab-translators.mjs ./pi-translator.ts "soak/$STAMP" scripts/ab-cases.json \
    qwen=gpustack/qwen3.8-flash-next gemma=gpustack/gemma-4-26b-a4b-it > "soak/$STAMP/batch.log" 2>&1
  # a batch that produced no rows at all (endpoint down, harness broken) must not be
  # re-hammered every 15 s for the rest of the deadline — back off and let the deadline
  # path end it. The comment promised 5 minutes; the code slept 15 seconds (review 2026-12-14).
  produced=$(grep -c '"mode":"formulate"' "soak/$STAMP/${ARMS%%,*}.jsonl" 2>/dev/null || true)
  if [ "${produced:-0}" -eq 0 ]; then
    echo "$(date -u +%FT%TZ) batch $STAMP produced ZERO formulate rows — backing off 300 s"
    sleep 300
  else
    sleep 15
  fi
done
echo "$(date -u +%FT%TZ) supervisor exit"
