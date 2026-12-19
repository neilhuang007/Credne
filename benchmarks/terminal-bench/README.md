# Credne on Terminal Bench 4.1

This adapter reproduces the original Bash prompt with Credne, a ChatGPT subscription, `gpt-6.3-astra` and maximum reasoning effort. Credne runs on the host. Harbor runs Bash commands and the verifier in Docker. Credentials stay with the local Credne broker.

## Build and sign in

Use Git, Node.js 22.19 or newer, Bun 1.4.4 or newer, Docker, Bash and [uv](https://docs.astral.sh/uv/getting-started/installation/). The original setup used Windows for Credne and Ubuntu under WSL for Harbor. For that setup, clone onto a Windows drive, run the build in PowerShell and use the same checkout from WSL with Windows interop enabled. A native Linux setup uses its own build and Credne login.

```sh
git clone https://github.com/neilhuang007/Credne.git
cd Credne
git rev-parse HEAD
npm ci --ignore-scripts
npm run build
node credne/scripts/build.mjs
node credne/dist/bundle/cli.js
```

In Credne, use `/accounts` to sign in to ChatGPT if needed. Open `/model` and confirm the subscription lists `gpt-6.3-astra`. Close the session. The adapter uses this checkout's built CLI, so no global installation is needed. Record the commit and keep the build unchanged throughout a job.

## Remote execution

With `credne.terminalBenchHost` and `credne.terminalBenchKey` in local Git configuration, `run.sh` defaults to that host over PuTTY `plink.exe`. The settings are the SSH destination and local `.ppk` path. Use `--local` to run on this machine instead.

Sign in once on the server with `credne` and `/accounts add codex`. The launcher copies the built CLI, metadata, docs, adapter, prompts and Harbor configuration into a new directory under `/opt/credne-terminal-bench/runs/`. The server supplies its own Linux dependencies and Credne subscription. `systemd-run` keeps the job running after SSH disconnects. A file lock queues separate launches. No PC relay or public listener is needed.

Harbor handles trials, Docker environments, verification and results. The private server installation has Harbor 0.28.0 in `venv/`, Docker on `runtime/docker.sock` and the fixed 4.1.0 CPU task cache. `cpu/standard` has 52 tasks that fit two at a time. The nine tasks in `cpu/large` run one at a time. `cpu/cutover` contains `live-database-cutover`, whose 16-CPU request exceeds this server's capacity, so Harbor runs it alone with `--override-cpus 8`. Remote `--check` verifies model selection through Credne, then asks Harbor to dry-run each group without launching trials.

## Check the account

From the same repository root in Bash, run the check alone. It lists available models without starting a task or asking the model a question.

```bash
bash benchmarks/terminal-bench/run.sh --check
```

If several subscriptions serve that model, run `node credne/dist/bundle/cli.js --list-models gpt-6.3-astra` on the Credne host. In Bash, set `export TB_PROVIDER='acct:codex-...'` to the exact provider in the first column, then repeat the check. Keep this ID private. An API key or pool cannot replace a subscription.

## Start a benchmark job

Run only when ready to spend subscription quota and start Docker tasks. The launcher uses Harbor 0.28.0, `terminal-bench/terminal-bench@4.1.0`, two concurrent tasks and one attempt per task. The CPU-only selection contains 62 tasks. It retains the `atrx-vep-crispr` exclusion and skips all three H100 tasks: `fp8-rmsnorm-gemm`, `jax-speedrun-gpu` and `math-eval-grader`. The [official run guide](https://www.tbench.ai/run) uses five attempts and GPU infrastructure.

The default is baseline. `--greppi` uses the Greppi prompt. `--paired` uses [paired.yaml](paired.yaml) to run both agents on the same tasks. Choose one launch:

```bash
bash benchmarks/terminal-bench/run.sh
bash benchmarks/terminal-bench/run.sh --greppi
bash benchmarks/terminal-bench/run.sh --paired
```

To continue an interrupted Harbor job, use `harbor jobs resume -p <job-directory>` in the same snapshot with the same adapter, Docker socket and subscription environment. Launching `run.sh` again starts a new comparison. For active elapsed time, merge overlapping trial intervals and exclude pauses, gaps and superseded attempts. Do not use the time since the first launch.

Local launches create a new job under `benchmarks/terminal-bench/jobs/`. Inspect a local job from the repository root.

```bash
uvx --python 3.12 --from 'harbor==0.28.0' harbor view benchmarks/terminal-bench/jobs
```

## What stays fixed

* [baseline.txt](baseline.txt) is the exact original 14,086 byte prompt for `/app`. The adapter substitutes only the task directory. It checks the template digest and compares the outgoing prompt on every model request.
* [greppi.txt](greppi.txt) captures the Bash prompt from `buildSystemPrompt({ cwd: "/app", selectedTools: ["bash"] })`. When search guidance changes, regenerate that snapshot and update its expected digest in [terminal.ts](terminal.ts). Rebuild the CLI before launching. Each new snapshot takes both files from the checkout. Existing snapshots retain their own prompts and runtime.
* A `search` receipt identifies a direct command beginning with `greppi`, `grep` or `rg`. It records a leading question, explicit `--e` or file listing flag. A `greppi-raw` receipt counts literal Greppi calls still present in the Bash wrapper at dispatch, including in scripts, and how many explicitly used `--e`. Count raw wrappers with zero explicit calls separately as automatic fallback. These counts describe command text, not which shell branches ran. Classifier receipts include `filterProbability` for the filtering decision. A tool receipt with `greppi: true` records a Greppi footer. No matches can also mean no footer. The adapter omits command text and search terms.
* The only declared tool is Bash. Each trial starts a fresh session. Planning, delegation and workflow selection are absent from this benchmark. Follow the [separate Jev comparison](../../handoff.md) to measure those features.
* Each trial checks the runtime digest captured at launch. That identifies the build actually tested. Rebuilding from source can produce a different runtime from the historical installation even when the version number matches.
* Check `agent/receipts.jsonl` for request hashes, tool hashes, counts and subscription confirmations. At `/app`, the baseline SHA256 is `f131d63345a83fc35c5ccfda95a064c2aeb5007139b78040d6aca793f7211129` and the Greppi SHA256 is `c13cffa312cfecbcbf1bffc75977ebac96b32cadb13332533b0b9d3517790c2e`. A different working directory changes that hash. Use verifier rewards for scores. Report missing rewards and infrastructure failures separately from verified zeros.

Keep job data, logs and account settings local.
