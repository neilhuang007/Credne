# Keybindings Reference

Pi exposes named actions, such as `app.session.new`, that can be assigned keybindings. You can change default assignments or bind unassigned actions in Pi's [user configuration](configuration.md#agent-directory).

Run `/hotkeys` to see the active shortcuts for the main editor and application.

## Assign keybindings

Create `<agent-dir>/keybindings.json`. The agent directory defaults to `~/.pi/agent` and is described in [Agent directory](configuration.md#agent-directory).

Map each action identifier to one key or a list of keys:

```json
{
  "$schema": "https://pi.dev/schemas/keybindings.schema.json",
  "app.session.new": "ctrl+shift+n",
  "app.session.tree": ["ctrl+shift+t", "alt+shift+t"]
}
```

A configured value replaces the default for that action. Use an empty list to disable an action's keybindings:

```json
{
  "tui.altScreen.pageUp": []
}
```

After editing the file, run `/reload` to apply the changes to the active session.

## Key syntax

Write a key as `modifier+key`. Modifiers are `ctrl`, `shift`, `alt`, and `super`. You can combine modifiers. Valid keys are:

- **Letters:** `a-z`
- **Digits:** `0-9`
- **Special:** `escape`, `esc`, `enter`, `return`, `tab`, `space`, `backspace`, `delete`, `insert`, `clear`, `home`, `end`, `pageUp`, `pageDown`, `up`, `down`, `left`, `right`
- **Function:** `f1`-`f12`
- **Symbols:** `` ` ``, `-`, `=`, `[`, `]`, `\`, `;`, `'`, `,`, `.`, `/`, `!`, `@`, `#`, `$`, `%`, `^`, `&`, `*`, `(`, `)`, `_`, `+`, `|`, `~`, `{`, `}`, `:`, `<`, `>`, `?`

Examples: `ctrl+shift+x`, `alt+ctrl+x`, `ctrl+shift+alt+x`, `super+k`, `ctrl+super+k`, and `ctrl+1`.

`super` bindings require a terminal that reports the modifier separately, typically through the Kitty keyboard protocol. They may not work in terminals without that support.

## Actions

### Terminal UI

#### Cursor movement

| Keybinding id | Default | Description |
|---|---|---|
| `tui.editor.cursorUp` | `up` | Move cursor up, browsing older history at the top |
| `tui.editor.cursorDown` | `down` | Move cursor down, browsing newer history at the bottom |
| `tui.editor.historyPrevious` | None | Select the previous prompt history entry |
| `tui.editor.historyNext` | None | Select the next prompt history entry |
| `tui.editor.cursorLeft` | `left`, `ctrl+b` | Move cursor left |
| `tui.editor.cursorRight` | `right`, `ctrl+f` | Move cursor right |
| `tui.editor.cursorWordLeft` | `alt+left`, `ctrl+left`, `alt+b` | Move cursor word left |
| `tui.editor.cursorWordRight` | `alt+right`, `ctrl+right`, `alt+f` | Move cursor word right |
| `tui.editor.cursorLineStart` | `home`, `ctrl+a` | Move to line start |
| `tui.editor.cursorLineEnd` | `end`, `ctrl+e` | Move to line end |
| `tui.editor.jumpForward` | `ctrl+]` | Jump forward to character |
| `tui.editor.jumpBackward` | `ctrl+alt+]` | Jump backward to character |
| `tui.editor.pageUp` | `pageUp`, `ctrl+pageUp` | Scroll up by page |
| `tui.editor.pageDown` | `pageDown`, `ctrl+pageDown` | Scroll down by page |

The dedicated history actions browse prompt history regardless of cursor position and take precedence over application actions using the same key.

#### Text editing

| Keybinding id | Default | Description |
|---|---|---|
| `tui.editor.deleteCharBackward` | `backspace` | Delete character backward |
| `tui.editor.deleteCharForward` | `delete`, `ctrl+d` | Delete character forward |
| `tui.editor.deleteWordBackward` | `ctrl+w`, `alt+backspace` | Delete word backward |
| `tui.editor.deleteWordForward` | `alt+d`, `alt+delete` | Delete word forward |
| `tui.editor.deleteToLineStart` | `ctrl+u` | Delete to line start |
| `tui.editor.deleteToLineEnd` | `ctrl+k` | Delete to line end |
| `tui.editor.yank` | `ctrl+y` | Paste most recently deleted text |
| `tui.editor.yankPop` | `alt+y` | Cycle through deleted text after yank |
| `tui.editor.undo` | `ctrl+-` (`ctrl+z` on Windows; `alt+z` on WSL) | Undo last edit |

#### Input and selection

| Keybinding id | Default | Description |
|---|---|---|
| `tui.input.newLine` | `shift+enter`, `ctrl+j` | Insert new line |
| `tui.input.submit` | `enter` | Submit input |
| `tui.input.tab` | `tab` | Tab or autocomplete |
| `tui.input.copy` | `ctrl+c` | Copy selection |
| `tui.select.up` | `up` | Move selection up |
| `tui.select.down` | `down` | Move selection down |
| `tui.select.pageUp` | `pageUp` | Page up in list |
| `tui.select.pageDown` | `pageDown` | Page down in list |
| `tui.select.confirm` | `enter` | Confirm selection |
| `tui.select.cancel` | `escape`, `ctrl+c` | Cancel selection |

#### Fullscreen

In fullscreen mode, these actions control the transcript and take precedence over editor actions using the same key. While an overlay or a scrollable list such as autocomplete, `/settings`, or the model selector has focus, the scrolling and prompt-jump actions go to it instead of the transcript, so `tui.select.pageUp` and `tui.select.pageDown` move the list selection. Transcript search actions keep working.

| Keybinding id | Default | Description |
|---|---|---|
| `tui.altScreen.pageUp` | `pageUp` | Scroll the transcript up by one page |
| `tui.altScreen.pageDown` | `pageDown` | Scroll the transcript down by one page |
| `tui.altScreen.halfPageUp` | None | Scroll the transcript up by half a page |
| `tui.altScreen.halfPageDown` | None | Scroll the transcript down by half a page |
| `tui.altScreen.lineUp` | None | Scroll the transcript up by one line |
| `tui.altScreen.lineDown` | None | Scroll the transcript down by one line |
| `tui.altScreen.previousPrompt` | `ctrl+shift+up`, `ctrl+up` (`ctrl+up` only on Windows and WSL) | Jump to the previous marked message |
| `tui.altScreen.nextPrompt` | `ctrl+shift+down`, `ctrl+down` (`ctrl+down` only on Windows and WSL) | Jump to the next marked message |
| `tui.altScreen.search` | `ctrl+shift+f` (`ctrl+f` on Windows and WSL) | Search the rendered transcript |
| `tui.altScreen.searchNext` | `enter`, `ctrl+g` | Select the next search match while searching |
| `tui.altScreen.searchPrevious` | `shift+enter`, `ctrl+shift+g` | Select the previous search match while searching |
| `tui.altScreen.searchClose` | `escape` | Close transcript search |
| `tui.altScreen.top` | `ctrl+home` | Scroll to the beginning of the transcript |
| `tui.altScreen.bottom` | `ctrl+end` | Scroll to the transcript end and follow new output |

### Application

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.interrupt` | `escape` | Cancel / abort |
| `app.clear` | `ctrl+c` | Clear editor (first) / exit (second) |
| `app.exit` | `ctrl+d` | Exit (when editor empty) |
| `app.suspend` | `ctrl+z` (None on Windows) | Suspend to background |
| `app.editor.dictate` | `f4` | Set up or start local dictation (`/dictate`); while recording, press again or Tab to insert the transcript, or Escape to discard it |
| `app.editor.external` | `ctrl+g` | Open in external editor (`externalEditor`, `$VISUAL`, `$EDITOR`, Notepad on Windows, or `nano` elsewhere) |
| `app.clipboard.pasteImage` | `alt+v`, `ctrl+v` | Read the clipboard to attach images or paste file paths or plain text |

To send a screenshot from PowerShell, copy it with `Win+Shift+S`, then press `Alt+V` in the Credne prompt. The draft shows a quoted image path even if the terminal cannot display pictures. Leave the quoted path in the draft to send the image, or delete it before submitting to leave the image out.

Images copied from Windows Explorer or macOS Finder use their original file paths without making another copy. Repeated pastes of the same screenshot reuse one temporary file in the current session. Other copied files are pasted as paths.

On native Windows, `app.suspend` has no default because Windows terminals do not support Unix job control. If you assign it manually, Pi shows a status message instead of suspending. WSL uses the normal `ctrl+z` and `fg` behavior.

### Local dictation

Dictation runs locally on the CPU, with no API key or subscription. Ordinary startup never downloads speech assets or records audio. Dictation does not send audio, editor context, or transcripts to a service, and accepting a recording only edits the draft. The draft goes to your coding model only when you submit it.

#### First use

Press `F4` or enter `/dictate`. If no speech model is configured, Credne offers to set up local dictation. It downloads and installs only if you confirm. A progress bar above the prompt and another in the chat show the current step. Model downloads show bytes and, when the size is known, a percentage; Python setup and verification show the operation instead. Use the displayed cancel key to stop setup. Setup does not start the microphone: when it finishes, press `F4` or enter `/dictate` again to record. An existing Vosk-only setup still works without installing Whisper.

Managed setup requires a locally installed Python 3.10–3.13 with `venv` support and the OS audio library (such as PortAudio on Linux). A microphone is needed only for recording. Credne does not install Python itself or OS packages. It keeps an isolated Python environment and models under `<agent-dir>/speech` without changing the system Python or environment. The multilingual Whisper `small` model is about 0.5 GB; the optional Spanish translation pack is about 83 MiB. Python dependencies take additional space. Later sessions reuse local assets. With `--offline`, dictation can use cached or manually configured assets but never downloads or installs anything.

#### Recording and translation

Credne loads an installed recognition model in the background without opening the microphone, then reuses it between recordings. If you start dictating before the model is ready, wait for the volume indicator before speaking. While you speak, a provisional transcript appears at the cursor and can revise earlier words. The meter follows microphone volume. Press `F4` or `Tab` to insert the finished transcript as one edit, or `Escape` to discard just this recording. On a native Windows desktop with the built-in prompt and a configured model, tap Space to type normally or hold it for at least 0.2 seconds, wait for the volume indicator, speak, and release to insert. Use `F4` or `/dictate` in WSL, over SSH, or when the native helper is unavailable.

Use `/translate` to see the active mode and available targets. The choice applies only to dictation and lasts until you exit:

- `/translate english` or `/translate en` uses Whisper to translate mixed-language speech directly into English, the default with Whisper. If Whisper is missing, the command offers to set it up.
- `/translate spanish` or `/translate es` offers to set up any missing model and inserts Spanish after you accept a recording. The built-in catalog offers downloadable Argos packs for common targets such as Spanish, French, German, Italian, and Portuguese. Use `/translate <target>` with a name or code; other targets can use manually installed SentencePiece packs.
- `/translate cancel` keeps the original spoken language in new recordings without changing your draft.

For non-English targets, the live preview is English; accepting it translates that text locally before insertion. If that step fails, the existing draft stays unchanged. Whisper uses nearby draft text as a spelling glossary for identifiers, paths, and flags. Review those and check negation and meaning before sending, especially when translating through English.

#### Optional manual or air-gapped setup

Create a Python virtual environment and set `CREDNE_SPEECH_PYTHON` to its interpreter. Set the model paths below before launching Credne:

- **Whisper:** Install `faster-whisper==1.2.1` and `sounddevice`. Set `CREDNE_WHISPER_MODEL` to the absolute path of a complete multilingual [faster-whisper model](https://huggingface.co/Systran/faster-whisper-small), including `tokenizer.json`. English-only (`.en`) and `turbo` models are not suitable for translation.
- **Vosk:** Install `vosk` and `sounddevice`. Set `CREDNE_VOSK_MODEL` to the absolute path of an extracted [Vosk model](https://alphacephei.com/vosk/models) for your language. Vosk transcribes one language; Whisper takes precedence when configured.
- **Translation packs:** Install `ctranslate2` and `sentencepiece` in the Whisper environment. Set `CREDNE_TRANSLATION_MODELS` to the absolute path of a directory containing extracted [Argos packs](https://github.com/argosopentech/argospm-index/blob/main/index.json) that translate **from English**. Each pack must be an immediate subdirectory containing `metadata.json`, `model/model.bin`, and `sentencepiece.model`.

For an air-gapped machine, copy the model directories and prepare a wheelhouse with `pip download` on a machine with the same OS, architecture, and Python version. Install the needed packages into the virtual environment with `python -m pip install --no-index --find-links <wheelhouse> <packages>` using its interpreter.

### Sessions

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.session.new` | None | Start a new session (`/new`) |
| `app.session.tree` | None | Open session tree navigator (`/tree`) |
| `app.session.fork` | None | Fork current session (`/fork`) |
| `app.session.resume` | None | Open session resume picker (`/resume`) |
| `app.subagents.background` | `ctrl+b` | Let main continue while foreground workers finish in the background (`/continue`). With an interrupted main turn it resumes that turn; otherwise Ctrl+B keeps its editor binding. |
| `app.subagents.select` | `down` | Focus the agent list below an empty editor when autocomplete is closed; Up/Down navigate rows (`/subagents` opens the separate session picker) |
| `app.session.togglePath` | `ctrl+p` | Toggle path display |
| `app.session.toggleSort` | `ctrl+s` | Toggle sort mode |
| `app.session.toggleNamedFilter` | `ctrl+n` | Toggle named-only filter |
| `app.session.rename` | `ctrl+r` | Rename session |
| `app.session.delete` | `ctrl+d` | Delete session |
| `app.session.deleteNoninvasive` | `ctrl+backspace` | Delete session when query is empty |

### Accounts panel

Inside `/accounts`, click a tab name or use Tab, Shift+Tab or the arrows to inspect an account without switching to it. Click the checkbox or press Space to change just that account. `■` means enabled and `□` means disabled. Enter marks or unmarks the viewed account for bulk actions. Escape closes the screen and PageUp/PageDown scroll the details.

Click a toolbar action or press Ctrl+T, choose an action with the arrows and press Enter. Ctrl+T returns focus to the tabs. Choose Pools to browse pools and Accounts to return. Pin uses the one selected account, or the highlighted provider if none is selected, in this session and sets it as the default for new sessions. Enable, Disable, and Delete apply to selected accounts, or to the highlighted account if none are selected. Pools, cached accounts, and accounts from `config.yaml` cannot be selected or modified through the toolbar.

| Keybinding id | Default | Description |
|---|---|---|
| `app.accounts.add` | `ctrl+a` | Add an account |
| `app.accounts.mark` | `enter` | Mark or unmark the viewed account for bulk actions |
| `app.accounts.next` | `tab` | View the next tab |
| `app.accounts.previous` | `shift+tab` | View the previous tab |
| `app.accounts.toggle` | `space` | Enable or disable only the viewed account |
| `app.accounts.toolbar` | `ctrl+t` | Move focus between the toolbar and tabs |
| `app.accounts.remove` | `delete` | Confirm deletion of the selected accounts, or the highlighted account if none are selected |
| `app.accounts.manage` | `ctrl+o` | Manage the highlighted account |
| `app.accounts.model` | `ctrl+l` | Choose a model on the highlighted account or pool and set it as the default |
| `app.accounts.refresh` | `ctrl+r` | Refresh usage for the highlighted account |

### Models and Thinking

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.model.select` | `ctrl+l` | Open model selector |
| `app.model.cycleForward` | `ctrl+p` | Cycle to next model |
| `app.model.cycleBackward` | `shift+ctrl+p` (`alt+p` on Windows and WSL) | Cycle to previous model |
| `app.models.save` | `ctrl+s` | Save the selected default model or scoped model configuration to settings |
| `app.thinking.cycle` | `shift+tab` | Cycle thinking level |
| `app.thinking.save` | `ctrl+s` | Save current thinking level to settings |
| `app.thinking.toggle` | `ctrl+t` | Collapse or expand thinking blocks |

### Display and Message Queue

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.tools.expand` | `ctrl+o` | Collapse or expand tool output |
| `app.message.copy` | `ctrl+x` | Copy the selected message in `/tree`; in fullscreen mode, copy the active selection when `fullscreenCopyOnSelect` is `false`; otherwise copy the last assistant message. On OAuth sign-in screens, copy the sign-in URL |
| `app.message.followUp` | `alt+enter` (`ctrl+q` on Windows and WSL) | Queue follow-up message |
| `app.message.dequeue` | `alt+up` (`alt+q` on Windows and WSL) | Restore queued messages to editor |

### Tree Navigation

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.tree.foldOrUp` | `ctrl+left`, `alt+left` | Fold current branch segment, or jump to the previous segment start |
| `app.tree.unfoldOrDown` | `ctrl+right`, `alt+right` | Unfold current branch segment, or jump to the next segment start or branch end |
| `app.tree.editLabel` | `shift+l` | Edit the label on the selected tree node |
| `app.tree.toggleLabelTimestamp` | `shift+t` | Toggle label timestamps in the tree |
| `app.tree.filter.default` | `ctrl+d` | Set tree filter to default view |
| `app.tree.filter.noTools` | `ctrl+t` | Toggle tree filter that hides tool results |
| `app.tree.filter.userOnly` | `ctrl+u` | Toggle tree filter that shows only user messages |
| `app.tree.filter.labeledOnly` | `ctrl+l` | Toggle tree filter that shows only labeled entries |
| `app.tree.filter.all` | `ctrl+a` | Toggle tree filter that shows all entries |
| `app.tree.filter.cycleForward` | `ctrl+o` | Cycle tree filter forward |
| `app.tree.filter.cycleBackward` | `shift+ctrl+o` | Cycle tree filter backward |

### Scoped Models Selector

Used inside the scoped models selector (opened via `/scoped-models`).

| Keybinding id | Default | Description |
|--------|---------|-------------|
| `app.models.enableAll` | `ctrl+a` | Enable all models (or all matching the current search) |
| `app.models.clearAll` | `ctrl+x` | Clear all models (or all matching the current search) |
| `app.models.toggleProvider` | `ctrl+p` | Toggle all models for the current provider |
| `app.models.reorderUp` | `alt+up` | Move the selected model up in the cycle order |
| `app.models.reorderDown` | `alt+down` | Move the selected model down in the cycle order |
