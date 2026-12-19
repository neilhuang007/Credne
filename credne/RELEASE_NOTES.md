# Credne 0.1.8 — Windows x64

- **Web search returns sources.** `web_search` now returns a list of sources, each with a link, a short exact quote and a note on how it bears on the search, and the agent opens and reads the pages itself. A session that is not on a subscription searches on your ChatGPT subscriptions first, then Claude.
- **Web fetch.** The new `web_fetch` tool reads a web page or PDF as markdown, can return only the lines that match given key words, refuses local and private network addresses even through redirects, and deletes the pages it saved when the session ends.
- **Ranked search in Bash.** `greppi` in the Bash tool ranks grep matches against an optional question and shows the most relevant lines, and the main agent hands questions that need several searches to Explorer, which it no longer starts any other way.
- **Plan updates in one call.** `task_update` applies several task changes at once and returns the whole plan, and a plan too large to show in full hides task details, finished tasks first, behind a note to read them with `get_plan` and a task ID.
- **Rebuilt `/accounts`.** The accounts panel is now a full-screen set of tabs where Space or a click on the checkbox enables or disables an account, Tab browses usage, Enter marks accounts for bulk actions, Ctrl+T reaches the toolbar, and quota bars estimate when you will reach the limit.
- `/reset` replaces `/accounts reset`: it shows the usage resets saved on a Claude or ChatGPT subscription with their expiry dates and spends one only after you confirm, while **Clear cooldown** in `/accounts` clears a local cooldown.
- `/fast` turns on priority processing for OpenAI and ChatGPT turns in the current session, including through accounts and pools, and may cost more.
- `/model` now includes `/models`: press Right on a vendor or model to choose an exact version on a specific account, including older releases, and ChatGPT accounts offer the reasoning levels each model supports.
- Credne refreshes each account's models, resolves aliases such as `astra` to the versions you can use, recovers saved models a provider retires, and offers to sign in again when a subscription login expires, which you can also do later with `/accounts login`.
- The broker follows your proxy settings: `PI_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` with `NO_PROXY`, or on Windows the manual proxy set in Internet Options.
- Reopening a saved session restores its subagents with their IDs and conversations, and `/diff` shows the session's recorded edits and live Git changes in one list, each file once.
- `AGENTS.md` and `CLAUDE.md` now reach the model as a message that ranks below what you type, are read again before every request so edits apply without `/reload`, and when a classifier such as Jev is available, files it judges unrelated to the task are held back.
- Once a day per project, a background worker checks `AGENTS.md` and `CLAUDE.md` against the code and recent sessions and corrects or removes what no longer holds, including in README and docs files it reads; `/dream` runs it now.
- New subagent workers start without waiting when a matching worker, even one from another Credne session, has already cached the same prompt.
- Setting `workflowGuidance` to `"jev"` sends the planning and delegation instructions only when a request needs them; the default keeps them all.
- You can type while Credne starts, resume lists large sessions before they finish loading, and `/export` to a `.jsonl.zst` path writes a compressed copy that `/import` reopens.
- The header shows the new three-line Credne logo, which animates when clicked in fullscreen mode, and help and welcome text now say Credne.
- Retries and pool failover now wait at least 15 seconds after a provider rate limit.
- Fixed holding Space for dictation waiting on a dependency check, `/accounts` opening beside the Diff sidebar, and typing slowing down while an MCP server registers a long tool list.

## Upgrade from 0.1.7

After installing, choose `/accounts` → **Restart broker** once. The running 0.1.7 broker has no route for `web_fetch` or for spending saved resets, so both fail until it is restarted, and the broker reads proxy settings only when it starts.

`/accounts reset` is now `/reset`, and `/models` is now part of `/model`. In `/accounts`, Space now enables or disables the viewed account; use Enter to mark accounts for bulk actions.

Credne now edits `AGENTS.md`, `CLAUDE.md` and the README and docs files it reads in your repository by default. Set `contextFiles.upkeep` to `"shadow"` to get only a report, or to `"off"` to stop it.

## Install on Windows x64

Install Node.js 22.19 or newer. Install the Credne archive from PowerShell or Command Prompt:

```shell
curl.exe -fL https://github.com/neilhuang007/Credne/releases/download/0.1.8/credne-0.1.8-windows-x64.tgz -o credne-0.1.8-windows-x64.tgz
npm.cmd install --global --ignore-scripts .\credne-0.1.8-windows-x64.tgz
credne.cmd --version
credne.cmd
```

`credne.cmd --version` should print `0.1.8`. The archive includes the compiled broker, SQLite, and the provider catalog; you do not need Bun or Go to run it. Keep the packaged `bin/pi_natives.*.node` files beside `credne-broker` for locking and credential storage. For other platforms, follow the [tagged source instructions](https://github.com/neilhuang007/Credne/blob/0.1.8/README.md#build-credne-from-the-018-tag), which require Node.js 22.19 or newer and Bun 1.4.4 or newer.

# Credne 0.1.7 (historical)

- **Blocks compaction.** Compaction now condenses the conversation block by block by default: one model writes an account of every block, an agent removes statements a later block made untrue, and the summary ends with the plan, a card per worker and the next steps. When free context runs low, the main agent gets a `compact` tool and can compact before its next response. A running compaction shows a progress line on the input box: a bar that is solid for what is done, a medium shade for the step that is running and a light shade for what is still to come, then the percentage and the step, such as `Compacting blocks [3/12]`. Escape cancels it.
- **Workers manage their own context.** Subagent workers compact with one summary written by their own model once 15% of their context is left, focused by their agent profile. When the main agent prompts a worker that has less than 25% of its context left, the result tells it to prefer a new worker for isolated tasks.
- **Local dictation.** Press `F4` or enter `/dictate` to dictate into the prompt with a local Whisper model. The first use offers to install it in the agent directory; nothing is downloaded or recorded until you confirm. In the local Windows prompt, hold Space to record and release to insert. `/translate english` or `/translate spanish` sets the output language.
- **Rebuilt `/accounts`.** Select several accounts to enable, disable or delete them together from a toolbar beside the details pane, and drag the divider to resize the list.
- Subagent calls show which model was chosen and why beside the agent name. Foreground worker waits show the key that moves them to the background.
- Manual model, account and thinking-level choices are remembered for new sessions, and prompt history persists per project.
- Fixed Claude prompt caches being rewritten when tools were activated or removed or the reasoning effort changed.
- Fixed matching GPT workers started together paying full price for their shared prompt prefix.
- Fixed compaction dropping the planning and subagent tool instructions from the context.

## Upgrade from 0.1.6

After installing, choose `/accounts` → **Restart broker** once. The running 0.1.6 broker drops the per-turn records that keep Claude prompt caches stable.

# Credne 0.1.6 (historical)

- **Subscriptions serve their own models.** The broker now reads each Claude and ChatGPT subscription's model list from the provider with that account's own sign-in, through oh-my-pi's discovery, instead of only oh-my-pi's bundled list. Pools therefore send new models such as `gpt-6.2-astra` to the ChatGPT plan instead of a billed OpenAI API key. Opening `/model` refreshes account models from the running broker.
- **Web search is back.** `web_search` runs hosted search on a Claude or ChatGPT subscription. The broker sends it with oh-my-pi's own web search providers, vendored from oh-my-pi 19.0.0, so the request has oh-my-pi's endpoint, headers, body and Claude signing. It searches on oh-my-pi's search model for the session model (Claude Haiku 4.5 or GPT-6 Luna), then on the session model. API keys are never used for search.
- **`/model` shows aliases grouped by provider.** Each model family appears once by alias (`fable`, `opus`, `astra`, `sol`, …), not once per account, and picks the newest served version. Providers are collapsible sections; the current provider's section starts open. Typing a search still lists every model, including exact IDs.
- `/model` no longer warns "Could not refresh llama.cpp" when no llama.cpp server runs at the default address.

## Upgrade from 0.1.5

After installing, choose `/accounts` → **Restart broker** once. The running 0.1.5 broker has neither the search route nor subscription model discovery.

# Credne 0.1.5 (historical)

0.1.5 is the first published release with the oh-my-pi (OMP) account broker. It includes everything prepared for 0.1.4, which was never published.

- The Credne CLI stays on Node.js. A Bun-compiled service built on `@oh-my-pi/pi-ai` replaces the Go/CLIProxyAPI account broker. It can import legacy broker-managed API keys and supported subscription sign-ins without overwriting the old records.
- OMP now builds and sends every broker request. Credne passes its conversation to the broker in OMP's own format, and OMP applies the Claude Code request profile, sign-in, token refresh and prompt caching. The broker only chooses the account and watches the answer for failover. This fixes Claude subscription requests that failed with "provider returned HTTP 502", which also made pools fall back to billed API keys.
- Use `/accounts add` for Claude and ChatGPT subscriptions and Anthropic and OpenAI API keys. **Other providers** lists only the OMP methods Credne can enroll and route, including Google API keys and xAI device sign-in. Cloud credential chains, native CLI adapters, and some sign-ins are not supported. Key validation may incur a small charge.
- `/model` lists models separately from accounts and accepts aliases such as `/model sonnet`. Pooled chat tries eligible subscriptions before ordinary API keys, even if a key served the last turn, and subagents of a pooled session go back through the pool. The pool can fall back to a billed API key. Use `/accounts switch` to pin an account if you want an error instead of fallback.
- A pinned account keeps every model it serves: `/model`, autocomplete, Ctrl+P and startup choose that account's copy of a model. Choosing a model the account does not serve leaves the pin.
- Added Jev (TypeSafe) accounts with `/accounts add jev`. Subagent tier decisions use Jev first, then `gpt-6-luna` from an OpenAI API key. Credne warns once at startup when no Jev account exists.
- The bundled `worker` runs `claude-opus-5-5` at `xhigh` reasoning. The tier classifier records every task it does not rate with a reason, and a blank `model`, `tier` or `reasoningEffort` from the model counts as not passed.
- Removed hosted web search for broker accounts.

## Upgrade from a 0.1.4 build

If you built and installed 0.1.4 from source, choose `/accounts` → **Restart broker** after installing 0.1.5. The running 0.1.4 broker does not have the route the 0.1.5 CLI sends requests to.

## Upgrade from the Go broker

Finish active requests and sign-ins, then close all but one old Credne session. In that session choose `/accounts` → **Restart broker** to stop the shared broker. Close the last old session without sending another request. If Credne still reports a previous broker PID, verify that it belongs to the old `credne-broker` before stopping that process. Do not remove accounts or delete the accounts directory; it contains saved credentials and settings.

Local `claude-sub:` accounts need a fresh sign-in with `/accounts add claude-subscription`. Use `/accounts switch` if you want to pin the new account. The old credential file stays intact. For Claude Console billing, add an Anthropic API key; Console browser sign-in through `ant` is no longer supported.

# Credne 0.1.3 (historical)

This release archive still contains the original Go broker.

- After a provider error such as “no credits remaining,” switch to a funded account or top up the current one, then run `/continue`. Credne retries the pending turn with its original prompt and attachments.
- Switching models or accounts keeps your chosen reasoning effort unless you configured an explicit level for the destination. A model with fewer supported levels uses a compatible level without overwriting your preference.

## Install on Windows x64

Install Node.js 22.19 or newer, then run these commands from any directory. The package includes the account broker and runtime dependencies.

```shell
curl.exe -fL https://github.com/neilhuang007/Credne/releases/download/0.1.3/credne-0.1.3-windows-x64.tgz -o credne-0.1.3-windows-x64.tgz
npm.cmd install --global --ignore-scripts .\credne-0.1.3-windows-x64.tgz
credne.cmd --version
credne.cmd
```

`credne.cmd --version` should print `0.1.3`. Install [Git for Windows](https://git-scm.com/download/win) if you need Bash for shell commands. Existing accounts and settings are kept. For a first install, use `/accounts add` inside Credne.

On macOS or Linux, follow the [source installation instructions for 0.1.3](https://github.com/neilhuang007/Credne/blob/0.1.3/README.md#credne) to build the broker for your platform.
