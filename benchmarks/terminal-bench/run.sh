#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
variant=baseline
check=false
local_run=false
for arg in "$@"; do
    case "$arg" in
        --greppi) variant=greppi ;;
        --paired) variant=paired ;;
        --check) check=true ;;
        --local) local_run=true ;;
        *) echo "Usage: bash run.sh [--greppi | --paired] [--check] [--local]" >&2; exit 2 ;;
    esac
done

host=$(git config --local --get credne.terminalBenchHost 2>/dev/null || true)
if [[ $local_run == false && -n $host ]]; then
    key=$(git config --local --get credne.terminalBenchKey)
    plink=$(command -v plink.exe || true)
    if [[ -z $plink && -x '/mnt/c/Program Files/PuTTY/plink.exe' ]]; then
        plink='/mnt/c/Program Files/PuTTY/plink.exe'
    fi
    if [[ -z $plink || -z $key || $host == -* ]]; then
        echo 'Remote Terminal Bench requires plink.exe, a host and a PuTTY key path.' >&2
        exit 2
    fi
    option=''
    if [[ $variant != baseline ]]; then option="--$variant"; fi
    tar -czf - -C ../.. credne/package.json credne/dist credne/docs \
        benchmarks/terminal-bench/{baseline.txt,greppi.txt,credne_agent.py,paired.yaml,run.sh,terminal.ts,worker.mjs} |
        MSYS_NO_PATHCONV=1 "$plink" -batch -T -i "$key" "$host" "
            set -eu
            umask 077
            cd /opt/credne-terminal-bench
            snapshot=\$(mktemp -d \"\$PWD/runs/$variant-\$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX\")
            tar -mxzf - --no-same-owner -C \"\$snapshot\"
            cp -a credne/bin credne/node_modules \"\$snapshot/credne/\"
            script=\$snapshot/benchmarks/terminal-bench/run.sh
            if $check; then
                trap 'rm -rf -- \"\$snapshot\"' EXIT
                TB_SERVER=\$PWD bash \"\$script\" --local $option --check
            else
                systemd-run --unit=credne-tb-\${snapshot##*/} --working-directory=\$snapshot \\
                    -p UMask=0077 -p Nice=5 -p Requires=credne-tb-docker.service -p After=credne-tb-docker.service \\
                    --setenv=HOME=/root --setenv=TB_SERVER=\$PWD /usr/bin/flock \"\$PWD/runtime/harbor.lock\" \\
                    /bin/bash \"\$script\" --local $option
                echo \"Harbor jobs: \$snapshot/jobs\"
            fi"
    exit 0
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
echo "Credne $TB_BUILD, $variant, subscription, $model, max"
case $variant in
    baseline) agent=(-a credne_agent:Credne -m "openai/$model") ;;
    greppi) agent=(-a credne_agent:Greppi -m "openai/$model") ;;
    paired) agent=(-c "$PWD/paired.yaml") ;;
esac

if [[ -n ${TB_SERVER:-} ]]; then
    export DOCKER_HOST="unix://$TB_SERVER/runtime/docker.sock"
    docker info >/dev/null
    harbor=("$TB_SERVER/venv/bin/harbor" run "${agent[@]}" -e docker --cpus limit --memory limit -k 1 --jobs-dir "$PWD/../../jobs")
    if $check; then harbor+=(--dry-run); fi
    "${harbor[@]}" -p "$TB_SERVER/cpu/standard" -n 2 --job-name "$variant"
    "${harbor[@]}" -p "$TB_SERVER/cpu/large" -n 1 --job-name "$variant-large"
    "${harbor[@]}" -p "$TB_SERVER/cpu/cutover" -n 1 --override-cpus 8 --job-name "$variant-cutover"
    exit 0
fi

if $check; then exit 0; fi
exec uvx --python 3.12 --from 'harbor==0.28.0' harbor run \
    -d terminal-bench/terminal-bench@4.1.0 "${agent[@]}" -e docker -n 2 -k 1 \
    -x '*atrx-vep-crispr' -x '*fp8-rmsnorm-gemm' -x '*jax-speedrun-gpu' -x '*math-eval-grader' \
    --job-name "credne-$variant-$(date -u +%Y%m%dT%H%M%SZ)" --jobs-dir "$PWD/jobs"
