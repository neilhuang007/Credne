# Subagents

The built-in `subagent` tool delegates work to isolated child processes. The main agent can request the bundled `worker`, `critic`, and `crazy` profiles. The bundled `explorer` profile is internal to Greppi: the main agent cannot request it directly, whether as a single task, a parallel job in `tasks`, or a step in `chain`. An installed extension that registers `subagent` replaces the built-in extension.

To ask a codebase question, run a standalone Bash command such as `greppi --question 'How does a malformed header reach the UI?' -- -rn 'read_magic' src/`. Only Greppi can start Explorer via its internal nested call, and only if Jev determines that answering the question requires multiple rounds of search and delegation is available. Otherwise Greppi runs the lookup. In a worker, or when the search is part of a shell chain or pipeline, the question guides ranking without delegating. See [Lookup and Explorer](tool-designs.md#lookup-and-explorer).

Bundled definitions have the lowest priority. User definitions in the agent configuration directory override matching bundled names. With `agentScope: "both"`, project definitions override user definitions too. `agentScope: "project"` loads bundled and project definitions; the default `"user"` loads bundled and user definitions.

## Model tiers

Each bundled profile carries a default capability tier, `light`, `medium`, or `heavy`, except `worker`, which pins a model instead (see [Profile model and effort](#profile-model-and-effort)). The harness maps the tier to a model and a reasoning effort on the current serving account, so the main agent usually does not choose a model. It passes `tier` only when a task is clearly easier or harder than its profile assumes.

| Profile | Default | Meant for |
| :--- | :--- | :--- |
| `explorer` | `light` | Greppi only: searching and returning information, not reasoning about solutions. |
| `worker` | `claude-opus-5-5` at `xhigh` | Implementation within the assigned scope. |
| `critic` | `heavy` | Reviewing the current diff. |
| `crazy` | `heavy` | Extremely hard tasks and deep research. Supply the relevant context, references, constraints, and a focused question. |

A tier maps to these models, written as [family aliases](#model-aliases), and efforts:

| Provider | `light` | `medium` | `heavy` |
| :--- | :--- | :--- | :--- |
| `anthropic` | `haiku` at `medium` | `opus` at `xhigh` | `fable` at `xhigh` |
| `openai` | `luna` at `medium` | `sol` at `xhigh` | `astra` at `xhigh` |
| `xai` | `grok` at `low` | `grok` at `high` | `grok` at `xhigh` |
| `meta` | `ember` at `medium` | `spark` at `xhigh` | `wonder` at `xhigh` |

A row applies only when the current account serves its model. A Claude account therefore gets the Anthropic row and a ChatGPT account the OpenAI row, so the child usually comes from the same family as the main agent. xAI has one current model, so its tiers differ only in effort. A tier that has no row the account serves, such as any tier on an account that serves only DeepSeek or Gemini models, is skipped and never causes an error: the next source below applies.

The child's model comes from the first of these that applies:

1. `model` in the call.
2. `tier` in the call.
3. The profile's `model`.
4. The profile's `tier`.
5. The main agent's model on the current account.

The effort comes from `reasoningEffort` in the call when it is set. An effort the selected model does not support is rejected. Otherwise a model that a tier selected uses the tier's effort, moved to the nearest level the model supports. In every other case the child inherits the main agent's effort, adjusted to the model's supported levels. For example, `tier: "heavy"` on an account serving `claude-fable-5-2` starts the child on that model at `xhigh`, and an explicit `model` ignores the tier together with its effort.

A user or project agent sets its default with a `tier: light`, `tier: medium`, or `tier: heavy` line in its frontmatter. Any other value is ignored and the agent still loads. A profile `model` is more specific than its tier and wins over it.

### Profile model and effort

A profile pins its model with `model` in its frontmatter, and the effort that goes with it with `effort`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. The child starts at that effort, moved to the nearest level the model supports, unless the call passes `reasoningEffort`, which wins and is rejected when the model does not support it. Without `effort` the child inherits the main agent's effort. An invalid `effort` is ignored and the agent still loads, and `effort` has no effect without `model`.

A profile `model` resolves on the current account. When the account does not serve it, a broker pool that does serves it instead, a family pool such as `pool:claude` before `pool:all`; only when no pool serves it either is the model unknown. A model chosen in the call never falls back this way.

The bundled `worker` is the example: `model: claude-opus-5-5` and `effort: xhigh`, with no tier. It runs on that model at that effort whatever the main agent runs on, so a ChatGPT account uses a Claude pool for its workers. It is never rated by the [tier classifier](#tier-classifier), because a profile that pins a model is not rated. On an account that has no Claude models and no Claude pool, `worker` fails as an unknown model; pass `model` or `tier` in the call, or override `worker` with a user or project profile.

The mapping is the source file `src/extensions/subagent/model-tiers.json` of the coding agent package: a list of `{ "provider", "tier", "alias", "effort" }` rows. `alias` names a row of `model-aliases.json` for the same `provider`. The rows of a tier are tried in file order, and the first whose model the account serves wins. The file is compiled into the build, so a change needs a rebuild. Only `anthropic` and `openai` have rows; accounts of other vendors inherit the main agent's model until rows are added.

Use `search_models` to see which models an account serves, or to choose a model explicitly.

### Profile compaction focus

A profile says what its worker's compaction summary should focus on with `compact` in its frontmatter, one or two sentences such as `When summarizing the conversation focus on test output and code changes.` A worker compacts with one summary once 15% of its context window is left, and the focus ends that summary's request as additional instructions. The bundled `explorer`, `worker`, `critic` and `crazy` profiles each have one; a profile without `compact` gets the summary prompt alone. See [Subagent Workers](compaction.md#subagent-workers).

### Tier classifier

A profile's tier is a fixed guess. The `critic` profile is `heavy`, so a review of a one-line rename and a review of a cache redesign both run on the `heavy` model unless the main agent notices the difference and passes `tier`. The tier classifier lets the harness notice instead: before a subagent is dispatched, a cheap model rates the task as `light`, `medium` or `heavy`, and the rated tier can replace the profile's tier. It is on by default and works on every setup: it uses a classifier model when one is available, and otherwise asks the light-tier chat model of the current account, which can also rate a reasoning effort.

Set `subagents.tierClassifier` in [settings](settings.md#subagents):

| Value | Behavior |
| :--- | :--- |
| `off` | No rating. |
| `shadow` | Rate and record the result, but dispatch exactly as with `off`. Use it to measure the rating before trusting it. |
| `apply` | Rate and record, and dispatch with the rated tier, and the rated effort when there is one (see [the rule](#the-rule)). This is the default. |

**Two backends.** The *decision* backend asks a classifier model one score question and reads the probability of each level; it rates the tier only. The *chat* backend asks a chat model for a tier and a reasoning effort as one JSON object, `{"model": "heavy", "effort": "xhigh"}`. The decision backend is used whenever a classifier model is available. The chat backend is used only when the mode is not `off` and no classifier model is available, which is the case for a setup with neither an OpenAI API key account nor a Jev key. One task is never rated by both.

**When it runs.** For each task, only when all of these hold: the mode is not `off`; the call passed neither `model` nor `tier` for the task, on the task or at the top level; and the agent profile does not pin a `model`. A task with its own `model` or `tier`, or a profile with a `model`, is never rated; it is recorded as skipped (see **What is recorded** below). The bundled `worker` pins a model, so no worker is rated. A `model`, `tier` or `reasoningEffort` sent as an empty or blank string counts as not passed: some models fill every optional field and send `""` when they make no choice, so such a call is rated like one that left the field out. A profile without a tier is rated like any other, and in `apply` mode the rated tier takes the place of "inherit the main agent's model". With `subagent`, the items of `tasks` and `chain` are rated at the same time, after any project agent approval and before the first one starts. A `chain` step is rated before its predecessors have run, so its `{previous}` placeholder is still in the task text. `assign_tasks` always launches the bundled `worker`, which pins a model, so its tasks are not rated.

**Which classifier.** The classifier models available to the session, with working credentials (see [classifier models](models.md#use-classifier-models)). A model whose ID contains `jev` is preferred, then `gpt-6-luna`, then the first other model. A Jev account (`/accounts add jev`, see [Jev (TypeSafe) accounts](accounts.md#jev-typesafe-accounts)) therefore rates tasks first, and `gpt-6-luna` from an OpenAI API key is used when no Jev account is available. There is no setting for this. With none available, the chat backend rates instead.

**Which chat model.** The light-tier model of the current serving account, found the way a `tier` is (see [Model tiers](#model-tiers)): `haiku` on a Claude account and `luna` on a ChatGPT account. It is asked for the lowest reasoning level it supports and for at most 100 output tokens. It starts no subagent, and its own request is not rated. If the account has no light-tier row, or a pool's serving account is not known yet, nothing is rated: no request is sent, each task is recorded as skipped with reason `no-rater`, and the profile's tier applies.

**The question.** The decision backend asks one `score` question, "How demanding is `task`?", with three levels in this order. The wording is the `tierLevels` list at the top of `src/extensions/subagent/tier-classifier.ts`, and a person should review it:

| Level | Tier | Description sent to the classifier |
| :--- | :--- | :--- |
| 0 | `light` | Repeatable, well-defined tasks: exploring a codebase or database; searching files and the web; making small edits and extracting fields when the expected result is clear; classification and routing. |
| 1 | `medium` | Everyday coding: fixing bugs and adding features; working through multistep tasks that need testing and revision along the way. |
| 2 | `heavy` | Long-horizon agentic work: solving open-ended problems that require weighing trade-offs; planning and carrying out complex projects, adjusting the approach as new information comes in; reviewing written code to give strategic guidance or course correction. |

**The chat prompt.** The chat backend sends one system prompt and, as the only message, the state below serialized as JSON. The prompt reuses the three level descriptions above, so there is one source for them, and adds four effort descriptions. The effort wording follows Anthropic's effort guidance and OpenAI's model selection guide; it is `effortLevels` at the top of `tier-classifier.ts`, and a person should review it too.

```text
You rate a task that a coding agent is about to delegate to a subagent. Reply with one JSON object and nothing else, in this form: {"model": "heavy", "effort": "xhigh"}.

model is one of light, medium, heavy or default.
- light: <description of the light level above>
- medium: <description of the medium level above>
- heavy: <description of the heavy level above>

effort is one of low, medium, high, xhigh or default.
- low: Simple tasks.
- medium: Most workflows.
- high: Intelligence-sensitive work.
- xhigh: Complex or long-running tasks.

Answer default for a field when the task does not clearly fit one value.
```

**What is sent.** A classifier model's provider receives only the state below and the question. It does not receive the system prompt, the conversation, the agent profile or any other task. This matters when the session's own model comes from another provider: a Claude session with the `openai` classifier sends task text to OpenAI. The chat backend runs on the session's own account, so the task text stays with the provider that already serves the session. A Claude account sends it to Claude and no other provider receives it. The chat model gets the chat prompt and the same state, and nothing else.

| Call | State |
| :--- | :--- |
| `subagent` | `{ "task": "<task text>" }`, with the text cut to 16,000 characters. A subagent task must be self-contained, so nothing else is sent. |
| `assign_tasks` | `{ "objective": "<plan objective>", "plan": ["<step name>", ...], "task": { "name", "description", "acceptance", "paths" } }`. The objective is cut to 2,000 characters and the description to 16,000. `plan` lists the names of the plan's active steps in order, without descriptions. `task` holds the assigned step's own details; `acceptance` and `paths` appear only when the step has them. |

The state is the same for both backends: `task` is the field being judged, and `objective` and `plan` are background.

**The rule.** The decision backend rates the level with the highest probability. In `apply` mode it is used only when that level's probability is at least 0.7; below that the profile's tier applies. The threshold is on the probability of the level being acted on, not on the answer's `confidence` and not on the averaged score. The rated tier replaces the profile's default tier; it is not a tier chosen by the caller, so an explicit `model` or `tier` still wins. As for any tier, a rated tier the account has no row for falls through to the main agent's model.

The chat backend's answer has no probability, so the 0.7 threshold does not apply: in `apply` mode the answer is used as given, unless it is `default`.

- `model` is `light`, `medium`, `heavy` or `default`. A tier replaces the profile's tier like the decision backend's tier. `default` keeps the profile's tier.
- `effort` is `low`, `medium`, `high`, `xhigh` or `default`. An effort replaces the effort of the tier row that selects the child's model, moved to the nearest level the model supports; it is never rejected. `default` keeps the row's effort. The effort applies only when a tier row selects the model, which is the profile's tier or the rated tier. A profile without a tier and without a rated tier inherits the main agent's model and effort as before, and the rated effort is not used. It never applies when the call passed `reasoningEffort`, which still wins and is still rejected when the model does not support it.

For example, take a profile with `tier: medium`. The answer `{"model": "default", "effort": "low"}` starts it on the `medium` model at `low` instead of `xhigh`. The answer `{"model": "heavy", "effort": "default"}` starts it on the `heavy` model at that row's `xhigh`. With `reasoningEffort: "high"` in the call, both start at `high`. The decision backend rates no effort, so it never changes one.

**Reading the reply.** A model's output is untrusted input. The first JSON object in the reply is taken, so surrounding prose or a code fence is fine, and only the values listed above are accepted, in lower case. A missing field, another value or no object is a failed rating with reason `malformed`.

**Fallbacks.** The classifier never blocks or fails a dispatch. The decision backend has one deadline of three seconds, combined with the tool call's abort signal, covering the lookup of the classifier and all the ratings of a call, which run concurrently. A lookup that fails or runs into that deadline counts as no classifier, and the chat backend then runs, with its own deadline of five seconds, combined with the abort signal, for all the chat ratings of the call. A timeout, an error result, a rejected call, an aborted call and a missing or malformed answer all dispatch with the profile's tier and the tier row's effort; so does an answer without per-level probabilities. `gpt-6-luna`, Jev on TypeSafe's API, and chat models served through the `llama-cpp-classify` adapter (see [llama.cpp](llama-cpp.md#classification)) report per-level probabilities. A System One service that leaves them out is recorded as `no-level-probabilities` and nothing is applied.

**What is recorded.** Unless the mode is `off`, every rating, every failure and every skipped task is appended to the session as a custom entry of type `subagent-tier-classification`, so a task without a rating always has a recorded reason. It is not sent to any model. Every entry holds the `mode`, the task's agent name in `agent` and the profile's tier in `profileTier`. A skipped task's entry holds only these and `outcome: "skipped"` with a `reason`:

- `caller-model` or `caller-tier`: the call passed a `model` or `tier` for the task, or `--planning-model` set the model of an `assign_tasks` call;
- `profile-model`: the agent profile pins a `model`;
- `no-rater`: no classifier model was available and the account has no light-tier chat model, or a pool's serving account is not known yet.

The entry of a rated task also holds the `backend` (`decision` or `chat`), the `provider/id` of the model that rated (a classifier model or the chat model, in `classifier`), the latency in milliseconds and the usage that model reported, and either:

- `outcome: "classified"` from the decision backend, with `tier`, the three level `probabilities`, the averaged `score`, and `applied`, whether the rated tier replaced the profile's tier;
- `outcome: "classified"` from the chat backend, with `tier` and `effort` as the model answered them, `default` included, and `applied`, an object `{ tier, effort }` that says which of the two were handed to the dispatch. The dispatch still applies its own rules to them, so a rated effort does not override `reasoningEffort`; or
- `outcome: "failed"` with `reason` (`timeout`, `aborted`, `error`, `malformed` or `no-level-probabilities`), a short `message` for errors, and the averaged `score` when the answer had no per-level probabilities.

The entry has no task text, objective or plan: the tool call already holds them.

To compare the rating with the tier that was used, read the entries of a session in `shadow` mode, where the tier used is always `profileTier`. This lists each rating next to it:

```bash
jq -c 'select(.type == "custom" and .customType == "subagent-tier-classification")
  | .data | {outcome, backend, agent, used: .profileTier, rated: .tier, effort, probabilities, reason}' session.jsonl
```

Rows where `rated` is `heavy` and `used` is `light` or `medium` are the tasks the rating would have moved up. Count how often the two agree and, for the decision backend, how often the rated level had a probability of at least 0.7 before switching to `apply`.

## Context and model controls

Single calls and individual items in `tasks` or `chain` accept these controls. An item overrides the corresponding top level value.

| Parameter | Meaning |
| :--- | :--- |
| `turn: 0` | Start fresh. This is the default. |
| `turn: -1` | Copy the latest safe conversation history from the current branch. |
| `turn: 3` | Copy history through checkpoint 3 from `get_subagent_context`. |
| `model` | Model ID, unique name, or [family alias](#model-aliases) such as `sol` on the current account. An explicit `provider/model` ID selects that route. Overrides the `tier` and the profile's model and tier. |
| `tier` | `light`, `medium`, or `heavy`: the [capability tier](#model-tiers) for this task. Defaults to the profile's tier. The harness picks the model and effort on the current account. Overrides the profile's model and tier. |
| `reasoningEffort` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`, where supported by the selected model. Overrides the tier's effort. |

`get_subagent_context({})` lists chronological checkpoints on the current branch as `{turn, kind, preview}`. They include user messages, completed main agent responses, worker results, agent messages, completed local tasks, and named steps. The main agent marks a stage it completed itself with `checkpoint_context({name, description?})`, for example `name: "Documentation reviewed"`. Planning results and successful `task_update` completions create checkpoints automatically. Ordinary tool calls do not create checkpoints; selecting individual tool calls is not currently exposed.

Checkpoint numbers remain stable while that branch grows. A snapshot contains the history through the selected boundary, including the returned worker report rather than its entire private conversation. Selecting earlier context does not restore earlier working files. After switching branches, list checkpoints again.

Checkpoints wait for every result in their tool batch before becoming selectable. Several milestones in one batch share its completed boundary. The latest safe selection stops before an unfinished batch. Snapshots are captured when the task is submitted, including tasks that wait in the queue. Future main agent messages are delivered only when explicitly sent. Resuming a worker retains its own accumulated conversation.

For example, a context listing might contain:

```json
{
  "turns": [
    {"turn": 1, "kind": "user", "preview": "Build product search"},
    {"turn": 2, "kind": "step", "preview": "Documentation reviewed: Routing and storage contracts identified"},
    {"turn": 3, "kind": "task_result", "preview": "Task api, worker ...: completed."},
    {"turn": 4, "kind": "task_result", "preview": "Task docs completed: Documented the product search contract"}
  ]
}
```

`turn: 2` includes the documentation milestone; `turn: 4` also includes the API result and the documentation task completed by the main agent. A successful planning worker completes its task immediately. Later orders become ready when all earlier tasks are done. The result checkpoint records what the worker reported.

Omitting reasoning effort uses the tier's effort when a tier selected the model, the profile's `effort` when its `model` did, and otherwise inherits the main agent's setting, adjusted to the selected model's supported levels. An explicitly unsupported effort is rejected. By default, broker workers use the account serving the parent. Selecting another model on the same pool still pins that account. When an API key account served a pool parent, which happens when the subscriptions were rate limited or failed, workers use the pool instead: the broker tries subscriptions first, and a worker pinned to the API key would stay on it and bill API prices. A subscription account that served the parent stays pinned, which keeps its prompt cache shared. An explicit different provider or account selects that route instead. Unknown parent affinity or a model unavailable on the parent account produces an error rather than silently choosing another account.

```json
{
  "agent": "worker",
  "task": "Implement the agreed API contract in src/api",
  "background": true,
  "turn": -1,
  "model": "sol",
  "reasoningEffort": "xhigh"
}
```

The model value above is a [family alias](#model-aliases). It resolves to the newest Sol model the current account serves. No account name is required. Omit `model` and `reasoningEffort` to use the profile's [tier](#model-tiers) instead, or pass `"tier": "heavy"` for a task harder than the profile assumes.

## Finding models

`search_models`, the worker coordination tools (`list_agents`, `send_agent_message`, `interrupt_agent`, `continue_agent`, `steer_agent`, `change_agent_model`), `get_subagent_context`, and `checkpoint_context` are active and callable from the start, but the main agent's requests leave their declarations out until its first `subagent`, `assign_tasks`, or `assign_task` call on the branch. That call, even a failed one, declares them from the next model call and lists them in its result. Workers declare their messaging tools from the start.

Call `search_models` when choosing a subagent model. It searches the same configured chat-model scope used by dispatch: the current serving account for a pool (for `pool:claude` and `pool:all`, the subscription account that answered last, or the pool itself when an API key account did), or the pinned account or provider otherwise. Discovery is on demand; model catalogs are not added to the system prompt or refreshed through per-turn hooks.

`search_models({})` returns a compact, cost-ranked shortlist of five models. Each compact model has an exact `provider/model` `id`, `reasoningEfforts`, `contextWindow`, and `cost` with `input`, `output`, and `cacheRead` rates. Costs are USD per million tokens. A zero input and output cost sorts after known prices because zero may mean unknown, not free. Cost is only a price signal, not a capability guarantee; prefer economical models for bounded work, then judge suitability from the task.

Use `detail: "full"` when you need the existing metadata such as display name, input types, maximum output tokens, or full cost tiers. Full metadata is also retained in the tool result's `details` in either mode. Search matches IDs and display names case-insensitively. Specify `sort: "name"` for alphabetical order or `sort: "cost"` for price order. `limit` defaults to five and can be increased up to 100; pass `nextOffset` as `offset` to fetch another page. For example:

```json
{"query": "luna", "detail": "full"}
```

Reuse a result while the parent model and serving account remain unchanged. Refresh discovery after a model/account change or a dispatch failure. For dispatch on the same account, pass the bare `modelId` portion of the exact result ID; do not pass its provider prefix, which can pin a pool result to an account that no longer serves the parent. To intentionally change routes, search with an explicit `provider` and pass a returned `provider/model` ID. Unknown pool affinity fails closed instead of silently selecting another account. The same selection rules apply to `assign_tasks`.

### Model aliases

A family alias is a short name for the latest model of a model family. Several generations of one family can be served together, such as `gpt-5.6-sol`, `gpt-6-sol`, `gpt-6.1-sol` and `gpt-6.2-sol`. Without an alias, `sol` matches all of them and fails as ambiguous. With the alias, `sol` selects the highest version served, here `gpt-6.2-sol`, and `gpt-6.3-sol` as soon as it is served, with no change to the table.

Credne separates numeric versions and trailing snapshot dates from the family name. For example, `gpt-6.2-astra` belongs to `gpt-astra`, while `gpt-6.2-astra-pro` belongs to a separate family. The highest version wins, so 6.10 ranks above 6.9. For equal versions Credne prefers the undated ID, then the newest snapshot. Both `YYYYMMDD` and `YYYY-MM-DD` dates work.

A model reference is resolved in this order, within the models the current account (or the provider named in a `provider/model` reference) serves:

1. An exact model ID.
2. A family alias.
3. An exact display name, then a unique case-insensitive substring of the ID or display name.

An alias works wherever a subagent model is chosen: the `subagent` tool, `assign_tasks`, `change_agent_model`, an agent profile's `model`, and the rows of the [tier table](#model-tiers). Matching uses the model ID only, so one row covers the vendor's own provider, ChatGPT and Claude accounts, and pools, which all serve the vendor's model IDs unchanged.

In Credne the same table drives the `/model` list: each alias is one row under its vendor and stands for the latest version served. See [Select a model](models.md#select-a-model).

| Provider | Alias | Family |
| :--- | :--- | :--- |
| `anthropic` | `fable` | `claude-fable` |
| `anthropic` | `opus` | `claude-opus` |
| `anthropic` | `sonnet` | `claude-sonnet` |
| `anthropic` | `haiku` | `claude-haiku` |
| `openai` | `astra` | `gpt-astra` |
| `openai` | `sol` | `gpt-sol` |
| `openai` | `terra` | `gpt-terra` |
| `openai` | `luna` | `gpt-luna` |
| `xai` | `grok` | `grok` |
| `meta` | `wonder` | `muse-wonder` |
| `meta` | `spark` | `muse-spark` |
| `meta` | `ember` | `muse-ember` |
| `deepseek` | `pro` | `deepseek-pro` |
| `deepseek` | `flash` | `deepseek-flash` |
| `google` | `neon` | `gemini-neon` |
| `google` | `argon` | `gemini-argon` |
| `google` | `carbon` | `gemini-carbon` |
| `google` | `hydrogen` | `gemini-hydrogen` |
| `google` | `flash` | `gemini-flash` |
| `google` | `flash-lite` | `gemini-flash-lite` |

The table lives in `src/extensions/subagent/model-aliases.json`. New versions of an existing family are picked up when the account's model list refreshes. Add a row when introducing a new family or alias. A tier uses the provider to choose between aliases shared by vendors. A bare alias such as `flash` tries rows in file order and uses the first family available on the account.

If no family matches, ordinary name and substring matching still apply. Use `search_models` to see the models an account serves.

## Background work

Set `background: true` when the main agent can continue without the result. Set `background: false` to wait for the results in the tool call. The general `subagent` tool defaults to `false`; planned `assign_tasks` calls default to `true`. Both modes use the same worker queue and return worker IDs that can be used for later communication and continuation.

```json
{
  "agent": "worker",
  "task": "Document the routing module's public contracts in docs/routing.md",
  "background": true
}
```

For parallel tasks:

```json
{
  "tasks": [
    {"agent": "worker", "task": "Document the routing module's public contracts in docs/routing.md"},
    {"agent": "critic", "task": "Review the database changes"}
  ],
  "background": true
}
```

The call returns one worker ID per task immediately. Up to four runs are active across general subagents, planning workers, and continuations combined; remaining runs wait in submission order. Each background completion delivers the worker ID, result text, and usage as a follow up message. An idle main agent starts a turn to handle it. Single and parallel calls can start in the background. Chains start in the foreground. In the editor, press **Ctrl+B** (or enter `/continue`) to release the main agent from its current worker waits. The same workers keep running and reporting results; an in-progress chain still executes its steps in order. Without a foreground wait, `/continue` retains its usual interrupted-turn behavior. Foreground results also include worker IDs for later continuation.

`/subagents` opens the session picker for general and planning workers in the terminal UI (Enter shows the chosen session in the main view), or lists them in non-interactive modes. `/subagents cancel <id>` stops one worker permanently, and `/subagents cancel all` closes all workers. Active runs retain their slots until interruption settles. Queued runs that are cancelled never start. Session changes and shutdown stop child processes and suppress late notifications. When you reopen the same saved parent session, `/subagents` and `list_agents` show its full recorded roster across conversation branches, including completed, failed, interrupted, and cancelled workers. The picker shows the selected worker’s ID, and its chat shows the same ID. A fork starts its own roster. Continuing a worker reopens its private transcript with the same profile, inherited reference conversation, model and effort. Work that was queued or running appears interrupted; nothing is automatically rerun. Reassign a ready task with `assign_task` before continuing a restored planning worker. Explicitly cancelled workers stay cancelled.

Worker transcripts and launch files are kept locally under `<agent-dir>/subagents/<parent-path-digest>/<worker-id>/`. Back up this directory along with the parent JSONL. Moving the parent to a different path or copying only its JSONL does not move its workers. Deleting a parent from the picker does not delete these private files; remove the corresponding directory when it is no longer needed. `--no-session` workers remain temporary. If an older parent recorded an ID but no longer has the worker’s private session, the ID and any saved reports still appear as **history only**. You can inspect those records without starting a fresh worker under the old ID.

## Communication and control

The main agent and workers can call `list_agents({})` and `send_agent_message({to, message})`. Use a worker ID as `to`, or `"main"` from a worker. The coordinator labels messages with the actual sending worker. Messages to a running main agent or peer enter its steering queue and arrive before the next model request, after the current tool batch finishes. A worker-to-main acknowledgement of `queued` means the coordinator accepted the message, not that the main agent has already read it. An idle main agent starts a turn to receive it. Messages to completed peers start a queued continuation when the assignment permits it. Interrupted workers retain messages until explicitly continued.

Only the main agent has these controls:

* `assign_task({revision, taskId, workerId, background?})` queues a ready planning task for an existing worker. A busy worker finishes its current run before reading the assignment notification. The queue preserves assignment order. `list_agents` reports `assignmentCount` separately from ordinary messages in `inboxCount`.
* `interrupt_agent({agentId})` stops the current run and retains its conversation and inbox.
* `change_agent_model({agentId, model, reasoningEffort?})` changes a settled or interrupted worker's model without replacing its conversation. Omitted effort preserves the worker's requested setting. A model with fewer supported levels uses the closest supported level for that model only; switching back restores the requested setting. Use `search_models` to choose an available model. Interrupt a running or queued worker first, change its model, then explicitly continue it. Changing the model does not start a run.
* `continue_agent({agentId, prompt})` queues another run of that worker with the supplied instruction and its retained context.
* `steer_agent({agentId, prompt})` sends an instruction to a running worker at Pi's next steering boundary. It does not immediately stop a shell command.

The main agent cannot use an existing Explorer ID to send a follow-up with `send_agent_message`, `continue_agent`, or `steer_agent`, or to queue a planning task with `assign_task`. Use a new standalone `greppi --question` command for a follow-up search.

When the main agent prompts an existing worker that has less than 25% of its context window left, the result of that call ends with a notice, for example `Worker 7f3a... is low on context (18% left). Consider spawning a new worker for isolated tasks, and continue this one only to correct or extend its recent work.` The call still goes through: the notice is advice, because a worker that corrects or extends its recent work needs the context it holds, while an isolated task is better started in a new worker with a full window. The results of `send_agent_message` from the main agent, `continue_agent`, `steer_agent` and `assign_task` carry it. The share is counted from the size of the worker's most recent request against its model's context window, so there is no notice before a worker's first reply or when its model is not among the available ones. A worker compacts on its own once 15% of its window is left (see [Subagent Workers](compaction.md#subagent-workers)); its next request is then small again and the notice stops.

For example, the API worker can send the UI worker `"The endpoint returns {items, nextCursor}; use nextCursor for pagination"`. The main agent can interrupt either worker, inspect the partial changes, and continue it with a correction. Messages do not grant permission to edit another worker's files. Planning workers must still satisfy the planner's execution order and worker limit when continued. Continuing completed work reopens affected results and is rejected if affected work is running.

If a worker process crashes or must be forcibly killed because it ignores interruption, that conversation cannot continue in the current process. Its result reports the failure. Inspect partial changes and assign the task to a new worker.

## Display and prompt caching

Below the prompt, a compact tree shows `main` and its workers. Worker names are bold, idle workers have an open circle, and running workers use the standard animated spinner. The right column shows status, model, agent type, reasoning effort, elapsed working time, token usage, cache hit rates, and cost, separated by ` • `. The inline list, sidebar, `/subagents`, and `list_agents` show running workers first, then queued workers, then all others. Within each group, the most recently created worker appears first. While the prompt has focus, at most three workers are shown. A horizontally centered `Press down for more` hint shows how many additional workers are hidden and follows the configured `app.subagents.select` key. Short terminals show fewer rows so the prompt stays visible. Focusing the inline list expands it, and arrow navigation scrolls through every worker. `/subagents` opens the separate session picker, which also lists every worker. Narrow terminals truncate rows instead of wrapping them.

With an empty prompt and no autocomplete open, press **Down Arrow** to focus the inline agent list, initially on `main`. Use **Up/Down** to move through its rows. Press **Enter** on a worker to switch the main view to its retained conversation, and on `main` to switch back. **Up Arrow** from `main` or **Escape** collapses the list and returns focus to the prompt; typing also collapses the list and returns to the prompt. Hovering highlights either a worker or `main`. Click a worker to open it, or click `main` to return to the main session.

While a worker is shown, the chat area uses the same user-message, assistant, thinking, and tool formatting as the main chat, with live assistant output while it runs. The prompt takes the worker's color, its top border ends in an `@name` badge, and the empty prompt reads `Message @name…`. Text submitted from the prompt goes directly to that worker as user input. While the worker runs, pending input appears as `Steering:` and is read before its next model request, without waiting for a report to main. Sending to an interrupted worker explicitly resumes it. Slash commands still run in the main session. **Escape** in the prompt switches back to the main session. The transcript updates as worker messages arrive, and the main session keeps running and recording output while a worker is shown. When the inline list has focus, its selection arrow replaces the row's status icon; it does not add a column. Normal prompt cursor movement is unchanged when the editor contains text. Remap the shortcut with `app.subagents.select` in `keybindings.json`. Run `/subagents` when you want the explicit session picker.

A `subagent` call shows `auto model` or `explicit model` beside each agent name, including for background jobs. For example, `critic [auto model · decision: jev-latest · tier: light · gpt-6-luna · effort: medium]` means `jev-latest` rated the task and `gpt-6-luna` ran it. If the rating was not used, the badge says why, such as `low confidence`. A call that supplied a tier but not a model shows `auto model · explicit tier`; a model named in the call shows `explicit model`. An explicitly supplied reasoning effort is marked separately. Expand a parallel call or chain to see all its choices.

Ordinary tool calls remain in the conversation. Foreground subagents retain their expandable results, and background completions and messages appear as labeled conversation messages.

Each worker result records `editedFiles`: the files its run changed with successful `edit` and `write` calls, each with the lines its edits changed, for example `{"path": "/work/app/src/app.ts", "ranges": ["111:112"]}`, or `(written)` for a write. Each path is absolute: a relative one is resolved against the worker's working directory, which may differ from the main session's, and the files its own workers' results list are kept as they list them. Results stored by earlier versions may hold relative paths. The list is set when a run ends, whether it completed, failed or was aborted, since the changes stay on disk. It is stored with the result in the `results` of a `subagent` tool result's details and in the `result` of a `subagent-result` or `planning-result` message's details. Workers in saved sessions also record each distinct file path after a successful `edit` or `write`, so `/diff` can list it even if the worker stops before its final report. The file appears once alongside other changes. Its live Git diff takes precedence. If you revert the change, the row remains marked `history`; the worker’s path record alone can’t supply a patch. The result text the main agent reads leaves it out; [compaction](compaction.md#blocks-strategy) lists the files after the worker's report.

Workers in saved sessions release their subprocess after 30 idle seconds. A follow-up starts a new process only if needed and opens the existing session. Continuations preserve the worker's model, reasoning effort, account, and conversation. Each worker receives a distinct session identity so provider continuation state cannot collide with its parent or peers. [Prompt caching](#prompt-caching) describes how matching workers share cached prefixes.

Every subagent uses its own agent file body as its system prompt, followed by the working directory. It receives neither the main agent's system prompt nor its documentation pointer or skills list. Agent prompt wording is preserved.

The project instruction files reach a worker the way they reach the main agent: as a [message before its task](configuration.md#how-context-files-reach-the-model), not in its system prompt. A fresh worker's task is the message after it. With a selected conversation cutoff, a stripped reference conversation is the first text block of the request's first user message, before the instruction files. Stripping removes system messages, thinking, failed provider attempts, and worker reports of provider failures such as exhausted credits or capacity errors. It preserves user messages, assistant text, ordinary tool and command failures, and worker execution failures. Tool calls retain their names and bounded arguments. Each retained tool output keeps its first 200 characters with the number of omitted characters. The wrapper is `<parent_conversation note="The main agent's conversation, given for reference. Tool outputs are shortened.">`. The same history produces identical text.

New planned workers use the bundled `worker` system prompt and its pinned model and effort; `assign_tasks` accepts `model`, `tier`, and `reasoningEffort` for the whole batch. Assignments to existing workers preserve their original profile, tools, model, and conversation. Each assignment notification contains the objective, task details, and completed results from earlier orders. The full plan is included on its first delivery to a worker and again when its definition changes. A selected reference conversation precedes a new worker's assignment. Later assignments and continuations append prompts to the retained conversation.

Workers share the working directory with the main agent. Define task scope in descriptions and coordinate edits when delegating implementation. Use the [planning tools](planning.md) when work needs ordered phases or revisions. The general subagent tool reports results without changing planning task states.

## Prompt caching

Cache reuse requires an identical request prefix. Anthropic processes tools, system, and messages in that order. Subagents share prefixes with matching siblings. Reusing the main agent's cache is outside this design because each subagent needs its own system prompt and tools.

For example, three workers with the same profile, model, account, effort, project context, and conversation cutoff send the same tools, system prompt, and reference before their different tasks. On a cold start within one team, one sends first. If another worker has already warmed a compatible prefix, new arrivals send immediately, including from another local parent session. How far the provider can reuse that prefix depends on its cache boundaries.

* **Tools.** New workers declare `list_agents` and `send_agent_message` first, followed by whichever of `read`, `bash`, `edit`, `write`, and `tool_search` their profile allows, in that order. Remaining tools are sorted by name. For example, a worker and a critic have the same first six tool names; a critic's `find` no longer comes between shared tools. This order changes no permissions. Reuse depends on the actual schemas, the provider's cache boundaries, and its minimum prefix size. An unrestricted agent gets `read`, `bash`, `edit`, `write`, and `tool_search`. Subagents never declare delegation, planning, or main agent control tools. MCP schemas are discovered through `tool_search` rather than preloaded.
* **Stable content first.** Agent instructions remain in the system prompt. The stripped conversation, when present, precedes the task. Worker IDs, session IDs, and timestamps do not enter this shared content.
* **Cache key.** OpenAI requests use a deterministic `prompt_cache_key` derived from the provider, model, tools, reasoning configuration and the shared beginning of the system instructions. When the serialized prompt starts with the profile, that beginning ends after its `Agent Teammate Communication` section, or after the profile body if it has no such boundary. Different tasks and conversation cutoffs keep the same routing key so they can reuse their common system prefix. The provider still matches the actual prefix tokens before reusing any cached work. Profile names alone do not split identical prefixes. Parent and worker session identities do not determine this key; transport sessions remain separate.
* **Breakpoints.** Direct Anthropic workers mark the system prompt, the inherited reference when present, and the conversation tail. A spare marker checkpoints the shared instructions before role-specific or project text; the complete system still has its own marker. A tool-only marker is kept when it fits, leaving room for a threaded continuation to read its previous turn when possible. On threaded continuations, a spare marker on the first appended block lets Claude look back to the previous turn even after a long batch of tool results. The provider allows four markers in total.
* **One initial writer.** Admission happens after each child builds its actual request. Matching siblings wait until the provider can serve the first writer's prefix. Claude makes a prefix readable when the first response starts, so its siblings are released at the first reply event. OpenAI request families make it readable only after the writing request completes, so their siblings are released when the first response finishes: in recorded sibling groups, workers released at the first reply event read nothing from the cache, while requests sent after completion read about 90%. A sibling waits at most 10 seconds from the first writer's start and then sends without the cache, so a slow first response cannot stall a batch. Requests that arrived cold coordinate the shared prefix and then their exact cutoff. Later arrivals that find the shared prefix warm skip both waits, even if another worker is still writing their longer cutoff. Parent processes using the same local agent directory share a bounded set of five-minute readiness hints containing only digests and expiry times. Each later productive request that still uses the admitted head renews its hint at provider readiness, using the request's start time for expiry. For example, a worker started 25 minutes ago that made a matching request one minute ago can still give a new worker a warm start. Merely running a shell command or continuing to stream an old reply does not extend the hint. Cold elections and cancellation stay within each team, so two sessions starting simultaneously can both send a cold request. A local stream startup event alone does not release them. If the leader fails without that evidence, one waiting sibling takes its place. Cancellation releases waiting work.

The first productive request performs the sibling warmup. This feature adds no speculative requests or recurring paid keepalive calls. OpenAI offers no request that writes a cache entry without generating output, so the first worker's own request is the warmup there. Background cache refreshing is a separate setting. A separate Claude `max_tokens: 0` request would require nonstreaming transport and cannot preserve every supported thinking configuration; issuing it only when tasks arrive would add a request and delay useful work.

On brokered GPT routes, Credne passes the shared key as OMP's `options.promptCacheKey`. Codex also routes by the `session-id` header: using each worker's random session there can send matching prompts to different caches. Workers now use the shared prefix key for that header on direct and brokered Codex requests. The worker's own session still owns its request ID, credential lock and conversation state. When pool affinity is enabled, a new worker prefers the account that last served the same prefix, without overriding subscription priority or failover. Brokered Claude workers coordinate the cold system prefix and pass the pool a broker-only account preference. They do not share a provider session ID. The worker sends its role as a stable system block and puts the project instructions and working directory in OMP's separate `<project-context>` block. OMP places the tool and system cache markers before that workspace-specific suffix and manages the rolling conversation markers and their lifetimes. When the existing OMP request already separates the workspace, the broker affinity key follows the marked role prefix across working directories. Routes that send a single system block keep that full boundary. The affinity key is for account selection only; Credne leaves the Claude provider request and its headers to OMP. Credne does not add a separate marker between the parent reference and the task on those routes, or change OAuth headers to influence caching.

A worker discovering a tool need not invalidate its own earlier turns. For example, on a direct route whose model catalog supports native tool additions, a `tool_search` result that loads `search_docs` is followed by that tool’s declaration. The original declarations and the worker’s role prompt stay in place. Removing or redefining a tool, or selecting a route without native additions, uses the existing current-tool fallback. For managed accounts, see [how broker requests are sent](accounts.md#how-requests-are-sent).

Explicit sibling admission covers Anthropic Messages and OpenAI request families, including Codex, Azure, and compatible Chat Completions. Other provider adapters keep their existing caching behavior and benefit from the stable prompt layout, without this provider readiness gate.

Two explorers with the same instructions, tools, model, account, and effort can therefore share their system cache even when their tasks or selected checkpoints differ. The same applies to workers and critics. The `Agent Teammate Communication` section is system text from the agent profile. The descriptions and schemas of `list_agents` and `send_agent_message` are separate tool declarations. Two roles with identical tools and identical leading instructions can share those instructions on OpenAI and, when a checkpoint fits, direct Anthropic. The bundled worker and critic declare different tools: on Claude, tools precede system text, so their identical communication paragraphs alone cannot produce a shared system-cache hit. No tool permissions or prompt wording are changed to force reuse.

Cache entries live at the provider, not in a local store of agent answers. Different pinned accounts do not share this cache, and pool routing can reduce reuse if requests land on different accounts. Provider cache lifetime, minimum prefix size, account scope, and capacity still apply. Short prefixes may report no cache activity even with valid markers. Changing the initial tools or prompt changes the shared prefix; adding a tool later on a supported route does not. The harness preserves the configured cache lifetime and does not pad or rewrite prompts to reach a token threshold. Provider usage is the evidence of a hit, rather than the existence of a key or marker.

### Cache hit rate

Every usage line with prompt tokens shows `CH`, the share read from the cache: `cacheRead / (input + cacheRead + cacheWrite)`. `first` is the same share for the worker's first request with reported prompt usage. It helps distinguish sibling reuse from reuse of the worker's own later conversation. Zero prompt tokens yield a zero rate. Totals divide the summed token counts, rather than averaging percentages.

```text
3 turns ↑1.2k ↓850 R58k W2.1k CH94.6% (first 96.2%) $0.0412 ctx:21k provider/model-id
```

Results carry both values as `usage.cacheHitRate` and `usage.firstCacheHitRate`. The details of a `subagent` tool result carry the sum over its workers as `usage`, without a first request share.

Usage includes configured cache refreshes that finish during the active run. Those refreshes add tokens and cost without adding task turns or changing the first request rate. A completed result is a snapshot of that run. Later idle refreshes do not rewrite the completed result. The parent session also records cumulative worker usage separately from model context, including idle refreshes, so the footer below the prompt combines the main agent and all workers across the entire session. Its price is the total recorded cost, and its `CH` is the weighted rate from all recorded input, cache-read, and cache-write tokens. Cumulative worker records replace earlier records for the same worker rather than adding them twice, and survive reopening the parent session.

See [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) and [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Implementation source

The built in extension adapts the repository's [official subagent example](../examples/extensions/subagent/README.md), leaving the example folder unchanged. Planning and general subagents share the child process runner under `src/extensions/subagent/`.

The queue design was informed by [pi-fast-subagent's background job manager at commit 559cc175](https://github.com/tuansondinh/pi-fast-subagent/blob/559cc175447b25d1a162cf436875f0c60ac569be/background-job-manager.ts). The coordinator reuses the queue and Pi's RPC commands for retained subprocess sessions, interruption, steering, and continuation.
