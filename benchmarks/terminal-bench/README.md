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

## Check the account

From the same repository root in Bash, run the check alone. It lists available models without starting a task or asking the model a question.

```bash
bash benchmarks/terminal-bench/run.sh --check
```

If several subscriptions serve that model, run `node credne/dist/bundle/cli.js --list-models gpt-6.3-astra` on the Credne host. In Bash, set `export TB_PROVIDER='acct:codex-...'` to the exact provider in the first column, then repeat the check. Keep this ID private. An API key or pool cannot replace a subscription.

## Start a new baseline job

Run only when ready to spend subscription quota and start Docker tasks. The launcher uses Harbor 0.28.0, `terminal-bench/terminal-bench@4.1.0`, two concurrent tasks and one attempt per task. It preserves the original selection of 65 tasks, excluding `atrx-vep-crispr`. Three tasks specify an H100. Report hardware limitations separately. The [official run guide](https://www.tbench.ai/run) uses five attempts and GPU infrastructure.

```bash
bash benchmarks/terminal-bench/run.sh
```

Each launch creates a new job under `benchmarks/terminal-bench/jobs/`. Inspect it locally from the repository root.

```bash
uvx --python 3.12 --from 'harbor==0.28.0' harbor view benchmarks/terminal-bench/jobs
```

## What stays fixed

* [baseline.txt](baseline.txt) is the exact original 14,086 byte prompt for `/app`. The adapter substitutes only the task directory. It checks the template digest and compares the outgoing prompt on every model request.
* The only declared tool is Bash. Each trial starts a fresh session. Planning, delegation and workflow selection are absent from this benchmark. Follow the [separate Jev comparison](../../handoff.md) to measure those features.
* Each trial checks the runtime digest captured at launch. That identifies the build actually tested. Rebuilding from source can produce a different runtime from the historical installation even when the version number matches.
* Check `agent/receipts.jsonl` for request hashes, tool hashes, counts and subscription confirmations. At `/app`, the expected system SHA256 is `f131d63345a83fc35c5ccfda95a064c2aeb5007139b78040d6aca793f7211129`. A different working directory changes that hash. Use verifier rewards for scores. Report missing rewards and infrastructure failures separately from verified zeros.

Keep job data, logs and account settings local.
