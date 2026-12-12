#!/usr/bin/env bash
# Launch a fresh baseline job with one subscription and one Credne build.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
if [[ $# -gt 1 || (${1:-} != "" && ${1:-} != --check) ]]; then
    echo "Usage: bash run.sh [--check]" >&2
    exit 2
fi

TB_WORKER="$PWD/worker.mjs"
if command -v wslpath >/dev/null && command -v node.exe >/dev/null; then
    TB_NODE=$(command -v node.exe)
    TB_WORKER=$(wslpath -w "$TB_WORKER")
else
    TB_NODE=$(command -v node)
fi
model=gpt-6.3-astra
selection=$("$TB_NODE" "$TB_WORKER" --check "$model" "${TB_PROVIDER:-}")
read -r TB_BUILD TB_PROVIDER <<< "$selection"
export TB_NODE TB_WORKER TB_BUILD TB_PROVIDER
export PYTHONPATH="$PWD${PYTHONPATH:+:$PYTHONPATH}"
export PYTHONDONTWRITEBYTECODE=1
echo "Credne $TB_BUILD, subscription, $model, max"
if [[ ${1:-} == --check ]]; then
    exit 0
fi

exec uvx --python 3.12 --from 'harbor==0.28.0' harbor run \
    -d terminal-bench/terminal-bench@4.1.0 -a credne_agent:Credne \
    -m "openai/$model" -e docker -n 2 -k 1 -x '*atrx-vep-crispr' \
    --job-name "credne-baseline-$(date -u +%Y%m%dT%H%M%SZ)" --jobs-dir "$PWD/jobs"
