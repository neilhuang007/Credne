# Configuration

Pi supports user-level and project configuration. User-level configuration lives in the agent directory, which defaults to `~/.pi/agent`. Project configuration lives in `.pi` under the working directory and loads after [project trust](security.md#understand-project-trust) is granted. The only exception is `sessionDir`, which Pi reads before resolving trust so it can locate sessions.

In interactive mode, use `/settings` to change common preferences. For other options, ask Pi to update the configuration or edit the relevant files directly. Run `/reload` after manually changing settings, keybindings, instructions, or resources.

## Agent directory

The agent directory is shown as `<agent-dir>` below. Set its location with the `PI_CODING_AGENT_DIR` environment variable or the SDK's [`agentDir`](sdk.md) option.

| Path | Responsibility |
|---|---|
| `<agent-dir>/settings.json` | User-level [settings](settings.md), including preferences, defaults, resource paths, and Pi package declarations. |
| `<agent-dir>/keybindings.json` | Custom terminal UI and application [keybindings](keybindings.md). |
| `<agent-dir>/mcp.json` | [MCP servers](mcp.md) available in every project. |
| `<agent-dir>/models.json` | [Compatible endpoints, models, and model overrides](models.md#configure-a-compatible-endpoint). |
| `<agent-dir>/auth.json` | Saved API keys and OAuth credentials. |
| `<agent-dir>/AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD` | User instructions applied across working directories. |
| `<agent-dir>/SYSTEM.md` | Replaces Pi’s default system prompt. |
| `<agent-dir>/APPEND_SYSTEM.md` | Adds instructions to Pi’s system prompt. |
| `<agent-dir>/extensions/` | User [extensions](extensions.md). |
| `<agent-dir>/skills/` | User [skills](skills.md) and supporting files. |
| `<agent-dir>/prompts/` | User [prompt templates](prompt-templates.md) exposed as slash commands. |
| `<agent-dir>/themes/` | User [theme](themes.md) files. |

## Project `.pi` directory

| Path | Responsibility |
|---|---|
| `.pi/settings.json` | Project-level [settings](settings.md), resource paths, and Pi package declarations. |
| `.pi/mcp.json` | Project [MCP servers](mcp.md). |
| `.pi/SYSTEM.md` | Replaces the system prompt for the project. |
| `.pi/APPEND_SYSTEM.md` | Adds project-specific instructions to the system prompt. |
| `.pi/extensions/` | Project extensions. |
| `.pi/skills/` | Project skills and supporting files. |
| `.pi/prompts/` | Project prompt templates exposed as slash commands. |
| `.pi/themes/` | Project theme files. |

For `SYSTEM.md` and `APPEND_SYSTEM.md`, the trusted project file takes precedence over the corresponding agent-directory file. Files with the same name are not combined.

## Context files

Context files are separate from project `.pi` configuration. Pi loads them from the agent directory, the working directory, and its parent directories. A context file applies whenever Pi runs in its directory or anywhere below it.

An `AGENTS.override.md` replaces `AGENTS.md` or `CLAUDE.md` only in the same directory. It does not suppress context files from the agent directory or other directories.

Context-file discovery does not require project trust.

### How context files reach the model

Context files are not part of the system prompt. Pi sends them as one message before your first prompt, to the main agent and to every subagent. With a classifier model, the [relevance gate](#relevance-gate) sends them after the run's first turn instead. The message has the same authority as what you type. It tells the model that the files override its default behavior and that your own instruction takes precedence over the files, and the main agent's system prompt says the same. A line in `AGENTS.md` therefore sets a default; it cannot overrule you.

For example, if `AGENTS.md` says "Access lasts for that connection" and you ask for permanent access, the agent follows your request. When the same line was part of the system prompt, it could refuse.

Pi reads the files again before every model request. When one changes, including when the agent edits it during a run, Pi sends the changed file again with a note that it replaces the earlier copy. A removed file is reported as no longer present. After a compaction the files are sent again in full. You do not need `/reload`.

Instructions that must outrank the conversation belong in `APPEND_SYSTEM.md`, which is part of the system prompt. Rules that must always hold belong in code, such as a check in a deploy script, not in an instruction file.

Keep context files short and limited to standing instructions: build and test commands, conventions, where things are. Status, release hashes and records of past decisions go stale, and a stale line misleads the next session.

### Relevance gate

When a [classifier model](accounts.md#classifier-model) is available, Pi holds the context files back at the start of a run and asks the classifier after the run's first turn whether each file is related to the task. It then sends every file the classifier is not confident is unrelated. Without a classifier model every file is sent with your first prompt, as described above.

The decision waits for the first turn because a prompt such as "do it" names no task by itself; what the model does first does. The first turn is the model's first response in the run that calls a tool, together with those tool calls and their results. It ends when all of its tools have returned, so three explorers started in parallel are one turn.

The classifier is not shown the tool results, so Pi asks it as soon as that first response is complete, while the tools run, and waits for the answer before the model's next response. When the tools take longer than the classifier, which is usual, the gate adds no wait.

The question is asked once per file, about that file, your prompt and the text and tool calls of that first response. Several files can apply at once, such as the `AGENTS.md` in your agent directory and the one in the repository, and each gets its own question and answer:

> Is the information in `instruction_file` related to completing the task in `request`, which the agent has started on as `first_steps` shows?

The answer is the probability of yes. Pi leaves a file out only below 0.3, which TypeSafe's guidance reads as a settled no. An unsettled answer, a failed call and a timeout after three seconds all send the file.

For example, with an `AGENTS.md` that describes how to deploy a project, you type "do it". The model replies "Deploying the site." and calls a tool. The classifier is asked with both, and the file is sent before the model's second response. After the prompt "what is 2 + 2?" and a first turn that runs a calculation, the file stays out.

- The model's first turn of a run never has a file the gate is holding back. If that turn runs a command the file has a rule about, the rule arrives after the command.
- A run that never calls a tool gets no held file: it ends with the model's reply, so nothing is asked. Rules about how to answer therefore do not reach a session that only chats. Put a rule that must always apply in `APPEND_SYSTEM.md`.
- The gate holds back only files the model has no copy of. A file that was sent stays in the conversation, and an edit to it is sent without asking.
- A file the classifier called unrelated stays out for the rest of that run and is decided again in your next run.
- A prompt without text, such as an image alone, names no task, so nothing is held back or asked.
- The classifier's provider receives your prompt, the file, and the text and tool calls of the model's first turn, including the tool arguments. The model's reasoning and the tool results are not sent.
- Each answer is recorded in the session file as a `core:context-files-relevance` entry with the classifier, the probability for each file and the files left out.

The [`contextFiles.relevanceGate`](settings.md#sessions-and-context) setting turns the gate off, or to `shadow`, which holds nothing back, sends every file with your first prompt, and records what the classifier answers after the first turn. Use `shadow` to see how the classifier judges your runs before letting it decide.

### Optional workflow instructions

By default, `"workflowGuidance": "full"` includes complete planning and delegation instructions for visible tools. This mode makes no workflow classification requests. To try shorter instructions, set `"workflowGuidance": "jev"` in `settings.json` and start a fresh session.

In `jev` mode, the main agent still sees when to use each tool, who owns the work and how to check results. For example, a request to find a definition rarely needs the rules for updating plan task IDs. If the next request asks for a plan, Credne can add those rules before the next response without rewriting the opening prompt.

When details are missing, Credne asks the [selected classifier](accounts.md#classifier-model) once per new text request, combining both decisions. Only the first and last parts of a long request are sent, up to 2,048 characters total. A probability below 0.3 defers the corresponding detail. An uncertain answer, failure or timeout after one second includes it.

The first request puts selected details directly in the system prompt. If a later request needs a deferred section, Credne adds it as a `<system-reminder>` before that request. The account broker sends later reminders as user messages. Changing the system prompt at that point would rewrite the start of the conversation and risk losing cached input. A visible reminder is never repeated and can be restored after compaction. The session records the classifier cost as `workflow_guidance`.

New sessions without an available workflow classifier keep the full instructions. Workers, prompt replacements and hidden tools skip this decision. The context file gate and the subagent tier classifier have independent settings.

### Upkeep

A context file goes stale: a script it names is renamed, or a line about work in progress stays after the work is done. A stale line misleads every later session. Upkeep is a background worker that checks the project's context files against the codebase and corrects or removes what no longer holds.

For example, if `AGENTS.md` says "Deploy with `./deploy.sh`" and the script was replaced by `npm run deploy`, the worker rewrites the line and quotes the old one in its report.

- **When it runs.** Once a run of the main session has used tools, right after the first results come back, at most once every 24 hours per project. Tool use shows the run is working in the project, and starting early leaves the worker the rest of the run to finish. A session that only chats does not start it. The worker can search the recent session files of the project.
- **`/dream`.** Starts the same worker at once, in the background, whatever the time of the last run, and counts as the day's run. It also runs when the setting is `off`, which stops only the automatic runs; with the setting at `shadow` it only reports. It says which model it started on, or why it did not start: no context file in the repository, an unsaved session, no light-tier model, or a run already going.
- **Which model.** The light-tier model of the current account. Without one nothing runs.
- **What it may read and change.** It has the `read`, `grep`, `find` and `ls` tools and `edit`. Its edits reach the context files inside the project's repository and the repository's documentation: `README.md` files and Markdown files under a directory named `docs`. Nothing below a dot-directory such as `.pi` or below `node_modules` counts as documentation, and neither does a changelog. The file in the agent directory and files above the repository also apply to other projects, so the worker reads them and never edits them. Paths are checked after following links, so a link in the repository that leads outside it, such as a `docs` link to another folder or an `AGENTS.md` link to a shared file, gives the worker no edit access there. It has no shell and cannot commit.
- **Documentation is a side job.** The context files are what the worker reviews. Its prompt tells it not to go looking for documentation, and to correct a documentation file only when it reads one on the way and the file states something about how the project works now that the code contradicts. It is told to leave plans, designs, specifications and records of past decisions alone.
- **What it is told not to do.** Its prompt tells it not to add instructions, to keep a line when unsure, and not to remove a prohibition. A rule it thinks is missing goes into its report for you to decide. These are instructions to a model, not guarantees; the recorded text is how you check.
- **What you see.** A notification with the worker's report when it ends. Because Pi reads the files again before every request, the agent gets an edited context file during the same run. The run is recorded in the session file as a `context-files-upkeep` entry with the report, the documentation files it edited and, for each edited context file, the text it had before, so that edit can be undone without git. The earlier text of a documentation file is not recorded: the report quotes what was replaced, and the edit shows in `git diff`.

  ```bash
  jq -c 'select(.type == "custom" and .customType == "context-files-upkeep") | .data' <session-file>
  ```

The [`contextFiles.upkeep`](settings.md#sessions-and-context) setting turns the automatic runs off, or to `shadow`, in which the worker has no `edit` tool and only reports what it would change.
