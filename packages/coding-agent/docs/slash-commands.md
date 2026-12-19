# Slash commands

Type `/` in Pi's terminal editor to search the commands available in the current session. This page lists the built-in commands in the current Pi release.

Extensions, prompt templates, and skills can add commands. The command menu in Pi is therefore the exact reference for the resources loaded in your session.

## Models and settings

| Command | Description |
|---|---|
| `/settings` | Open settings |
| `/model [provider/model]` | Select a model. In Credne, press Right on a model or vendor to [browse exact versions by account](models.md#select-a-model). |
| `/thinking [level]` | Set the thinking level |
| `/effort [level]` | Set the reasoning effort level |
| `/fast` | Toggle priority processing for OpenAI and ChatGPT Codex turns in this session. Fast mode starts off and may cost more. The footer shows `(fast)` beside the model while priority processing is active. |
| `/scoped-models` | Configure the models used by interactive cycling |
| `/login [provider]` | Add provider authentication |
| `/logout` | Remove provider authentication |
| `/llama` | Manage models on the configured llama.cpp router |
| `/accounts [subcommand]` | Browse accounts and pools, view live quotas and session estimates, or run status/list/switch/default/add/login/remove/enable/disable ([Multiple Accounts](accounts.md)) |
| `/reset [account]` | Review saved reset counts and expiry dates on a Claude or ChatGPT subscription and confirm using one ([Multiple Accounts](accounts.md#commands)) |


## Dictation

| Command | Description |
|---|---|
| `/dictate` | Start local dictation or offer first-use setup. After setup, run it again to record |
| `/translate` | Show the current dictation mode and available targets |
| `/translate english` or `/translate en` | Translate speech directly into English (the Whisper default); offer to set up Whisper if missing |
| `/translate spanish` or `/translate es` | Translate dictation into Spanish; offer to set up any missing models |
| `/translate <target>` | Select a built-in or manually installed target by name or code |
| `/translate cancel` | Turn off translation for new dictation without discarding the draft |

Setup requires confirmation and does not start recording. `--offline` uses only local assets and never installs them. The translation choice applies only to dictation and lasts until you exit. Press `Escape` to discard the current recording. See [Local dictation](keybindings.md#local-dictation) for prerequisites and manual setup.

## Sessions and context

| Command | Description |
|---|---|
| `/new` | Start a new session |
| `/resume` | Resume another session |
| `/continue` | Continue the last interrupted or failed turn without sending a new prompt |
| `/name [name]` | Set the session display name, or show the current name when omitted |
| `/session` | Show current session information and statistics |
| `/tree` | Navigate the session tree |
| `/fork` | Create a new session from an earlier user message |
| `/clone` | Duplicate the current session at its current position |
| `/compact [instructions]` | Compact the current context, optionally with custom instructions |
| `/dream` | Check the project's context files against the codebase now, in the background, and correct what no longer holds ([Upkeep](configuration.md#upkeep)) |
| `/import <path>` | Import a `.jsonl` or `.jsonl.zst` session, preserving its ID and working directory |

Use `/continue` after interrupting a turn or after a provider failure, such as running out of credits. You can switch accounts or models first. The command uses the original prompt, including attachments, and keeps completed tool results in context. It does not restart a completed turn.

When you reopen an unfinished session with `/resume`, `-r`, or `-c`, you can continue the turn or stop and give new instructions. Press Escape to close the menu without deciding, for example to switch accounts first. A new prompt supplied at startup skips this menu. Reopening uses the recorded system prompt and tool loadout; system prompts that extensions force for a single run are not saved.

## Export and share

| Command | Description |
|---|---|
| `/copy` | Copy the last assistant message |
| `/export [path]` | Export as HTML (default), plain `.jsonl`, or compressed `.jsonl.zst` |
| `/share` | Upload the session and return a viewer link |
| `/bug [description]` | Prepare a private bug report for the Pi developers |

`/export path.jsonl.zst` writes the same active branch as `/export path.jsonl`, in one checksummed Zstandard frame. It does not export other branches or back up the project. `/import path.jsonl.zst` restores the branch as a normal `.jsonl` session and leaves the archive untouched. If the stored working directory is missing, continue in the current directory without changing the stored path, fork with a new ID and working directory, or cancel.

Compressed exports and imports are limited to 256 MiB of expanded session data, including any packed worker reports. Imports accept one Zstandard frame with a decoder window of at most 128 MiB. For larger branches, use plain `.jsonl`. Compressed exports require a new destination path; imports choose a separate name if necessary. Both require a filesystem that supports hard links so the completed file can be published without overwriting anything.

Review a session before exporting or sharing it. Sessions can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Runtime and project

| Command | Description |
|---|---|
| `/trust` | Save a project trust decision for future Pi processes |
| `/mcp` | Manage MCP servers: sign in, reconnect, enable or disable, and change exposure |
| `/reload` | Reload keybindings, extensions, skills, templates, themes, and context files |
| `/hotkeys` | Show active keyboard shortcuts |
| `/changelog` | Show changelog entries |
| `/quit` | Quit Pi |

## Commands added by resources

- Extensions can register commands with their own arguments and completion behavior.
- Each prompt template is available under its template name.
- Skills are available as `/skill:name` when skill commands are enabled.

Use `/reload` after adding or changing a discovered command resource. See [Extensions](extensions.md), [Prompt Templates](prompt-templates.md), and [Skills](skills.md) for their loading and naming rules.
