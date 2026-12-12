# Compare full instructions with optional Jev guidance

Keep the existing benchmark jobs paused. Start fresh trials only when requested. The question is whether deferring planning and delegation details saves time or tokens without reducing verified task completion.

## Choose the experiment

* To reproduce the original Bash run, follow the [Terminal Bench instructions](benchmarks/terminal-bench/README.md). That adapter always supplies [the original prompt](benchmarks/terminal-bench/baseline.txt). It exposes neither planning nor delegation, so switching Jev on there would produce identical instructions.
* To measure Jev, use the same build of the regular Credne CLI for both runs. Keep `enter_plan_mode` and `subagent` visible. Start without a custom `SYSTEM.md`, forced system prompt or worker flags.

## Set up a pair

Build Credne and sign in as described in the [adapter setup](benchmarks/terminal-bench/README.md#build-and-sign-in). For the Jev comparison, also configure TypeSafe through `/accounts add jev`. Keep that account available in both runs. A ChatGPT subscription alone cannot supply Jev.

Use a clean, trusted project copy for each run. Merge one setting into its `.credne/settings.json`. Keep every other setting identical, including `contextFiles.relevanceGate`, `contextFiles.upkeep` and `subagents.tierClassifier`. For tighter isolation, set all three to `"off"` in both copies.

**A. Full instructions, the default**

```json
{ "workflowGuidance": "full" }
```

**B. Optional Jev decisions**

```json
{ "workflowGuidance": "jev" }
```

Start a new parent session for each run. Use the same subscription, `gpt-6.3-astra`, maximum effort, project revision, task text, tools, timeout and verifier. Send each follow up in the same session as its initial task. Alternate which mode runs first across pairs. Preserve the session logs privately.

## Confirm the difference

A includes all visible workflow instructions and makes no workflow classifier call. B asks Jev [two independent questions](packages/coding-agent/src/core/workflow-guidance.ts) together when both sections are undecided. It sends up to 2,048 characters of the current request. Each probability below 0.3 defers the corresponding detail. A timeout, uncertainty or an unavailable Jev keeps the details. Jev chooses among [existing paragraphs](packages/coding-agent/src/core/main-agent-prompt.ts). It generates no new instructions.

Inspect the first system message and later `core:workflow-guidance` reminders. Look for `workflow_guidance` usage when the provider reports it. An unchanged full prompt can mean the classifier judged both sections useful or that it was unavailable. Record fallbacks separately. A later request can bring back details without changing the original prefix.

As a rendering check with `/app` and only `read`, `bash`, `edit`, `write`, `enter_plan_mode` and `subagent`, full instructions occupy 27,646 UTF8 bytes. Deferring both details leaves 16,772. These sizes measure text only. Real sessions can have other tools and instructions.

The current Bash prompt for `/app` occupies 14,327 bytes and recommends [Greppi](packages/coding-agent/docs/tool-designs.md#searching-with-greppi). The Terminal Bench adapter still pins the original 14,086 byte text. Keep the runtime fixed when comparing prompts. Record Greppi use and classifier usage separately, since a new build can filter search results even when the original prompt is supplied. With only Bash available, Greppi can score lines but cannot launch Explorer.

## What to measure

1. Choose a fixed set of tasks with independent acceptance checks. Include simple lookups, changes requiring a plan, independent work suitable for delegation and a lookup followed by a request for a plan.
2. Repeat each pair in both orders. Record verified successes, failures, timeouts, worker errors, elapsed time, uncached input, cached input, output and Jev charges. Track worker usage too. Reasoning tokens are already part of output.
3. Report paired wins, ties, losses, mean verifier reward and cost per verified completion. Include task counts and uncertainty. Keep infrastructure failures separate. Review regressions individually before changing the default.

## Why the earlier trial is different

[Commit `9d17e25de`](https://github.com/neilhuang007/Credne/blob/9d17e25de0ffb80c21487fe5171bbc8738a90853/packages/coding-agent/src/core/main-agent-prompt.ts) already contained the retired 6,023 byte Bash prompt. It was a Credne rewrite combining [Codex instructions](https://github.com/openai/codex/blob/2c8b08b2f00536508cef8f4cc494e56ca9ac7f33/codex-rs/models-manager/prompt.md), Claude Code communication and task guidance, and local edits. Neither historical trial used workflow selection.

The restored full text combines the [earlier Credne source](https://github.com/neilhuang007/Credne/blob/45ce8f0e42333e0981d50e71c56a32cd85a7bb01/packages/coding-agent/src/core/main-agent-prompt.ts) with [four retained paragraphs](https://github.com/neilhuang007/Credne/blob/9d17e25de0ffb80c21487fe5171bbc8738a90853/packages/coding-agent/src/core/main-agent-prompt.ts#L18-L24). The optional mode uses excerpts from that same text. The questions adapt Claude Code task creation and delegation guidance to TypeSafe’s [Noul format](https://docs.typesafe.ai/primitives/noul). Credne sets the cutoff and timeout.
