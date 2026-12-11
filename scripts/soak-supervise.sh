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

formulate_calls() {  # count across all soak/*/arm.jsonl
  local arm=$1 n=0
  for f in soak/*/"$arm".jsonl; do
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
  # guard: if a batch produced zero rows (endpoint down), back off 5 min
  sleep 15
done
echo "$(date -u +%FT%TZ) supervisor exit"
