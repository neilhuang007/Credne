# Harness tool designs

See also [Planning tools](planning.md) and [Codemode](codemode.md).

## Searching with greppi

A recursive search can return thousands of lines. The Bash tool normally shows the tail, so the first definition can disappear. Credne provides `greppi` inside its Bash tool to show a ranked selection of source lines. It uses the installed `grep`. You can still run plain `grep` for the complete search.

```sh
greppi -rn 'read_magic' src/
greppi --question 'Where is the auth module?' -- -rni 'auth' src/
greppi -n -e 'read_magic' -e 'MAGIC_PREFIX' src/format.py
greppi --question 'How does a malformed header reach the UI?' -- -rn 'read_magic' src/
```

### Lookup and Explorer

A command without a question always runs grep. It can still use Jev to select evidence for the current task.

When you have a question, put `--question '...' --` before the grep arguments in a direct Bash command. This works even for a simple lookup and when Explorer is unavailable. Everything after the separator belongs to grep, including another `--`, repeated `-e` options or a pattern file supplied with `-f`. The wrapper keeps the question separate from the pattern.

* In the main agent, when `subagent` is available, Jev checks whether answering the question requires multiple rounds of search. For a lookup such as finding the definition of `read_magic`, grep runs with the supplied pattern. Every batch of source lines is then scored against the same question.
* Following an error from `read_magic` through its callers to the UI can take several searches. If Jev scores the need for that trace at 0.7 or higher and `subagent` is available, Credne gives the existing Explorer the question and the original lookup. Explorer starts with only this task. The parent receives its report through the ordinary tool hooks and records the nested call.
* An uncertain decision, an unavailable classifier or disabled delegation leaves the search on the lookup route. No chat model invents search terms or decides whether to delegate.
* Every worker, including Explorer, can use Greppi with or without a question. A worker's question guides line scoring only. Workers skip the routing classifier and can never launch Explorer through Greppi.

### Shell behavior

Use pipes or redirects to process the complete output in another command.

```sh
git diff | greppi -F 'MAGIC_PREFIX'
greppi -rlF 'read_magic' src/ | sort
greppi -rn 'read_magic' src/ > matches.txt
```

The shell owns quoting, expansions and input. A direct command can route a literal question even when a grep argument contains a glob or a simple variable. In that case a lookup keeps native grep output because the wrapper cannot know the expanded paths. Compound commands, pipes, redirects and commands with substitutions run as ordinary grep calls. A question prefix in a pipeline is consumed locally. Counts, filenames, quiet checks, byte offsets, NUL output, explicit context switches and unrecognized output modes also keep native grep output.

For a direct source search, Credne adds `-n --null` to identify match locations. It restores the caller's original line and path prefixes before writing the Bash result for programs and any full output file. This requires grep with `--null` support, including GNU grep in Git Bash. Normal Bash output limits still apply. Grep errors retain their diagnostics and exit status. When binary notices accompany source matches, Credne shows a sample of the first notice and ranks the matches without reading neighboring lines. If Jev selects no evidence, the response says that grep matched and still reports success.

### How the filter works

1. Grep runs once. Credne groups the matching lines by file and removes duplicate locations. BM25F ranks up to 12 files by weighting terms in paths, declarations, other code and imports separately. It uses the patterns and either the explicit question or the first line of the latest user request. An exact declaration of a named symbol gets a boost. File arguments can signal interest in tests or documentation, which otherwise receive lower priority. Flags, the command name and pattern file names stay out of the ranking query.
2. Greppi takes one hit from each file in turn. With Jev available, one `awk` process reads up to 50 lines on each side of the first 12 hits through the same Bash backend. It merges overlapping ranges and discards surrounding lines from files whose hits changed. Greppi skips blank lines before scoring.
3. Jev evaluates one independent [Noul question](https://docs.typesafe.ai/primitives/noul) per candidate line. Each question asks whether that line helps with the task. Lines in the same batch share the source context, with literal hits marked `match`. Greppi sends up to four batches concurrently with a shared three second deadline. Every batch goes straight to line scoring, including when the search exceeds 255 lines. See TypeSafe's [reranking](https://docs.typesafe.ai/cookbooks/rerank_typesafe) and [parallel questions](https://docs.typesafe.ai/cookbooks/parallel_questions) examples.
4. Greppi keeps lines scoring at least 0.3. It orders files by their highest line probability, reserves that line from each file, then fills the remaining slots with the strongest evidence across files. It selects up to 12 scored lines. A best score below 0.7 indicates partial evidence. A successful search with no qualifying lines still reports that grep matched.
5. If Jev is unavailable, Greppi shows locally ranked hits. When only part of a search fails, it retains literal hits from the unscored portion alongside the scored evidence. Rejected lines stay out. The response fits up to 50 source lines within 8 KiB, including any fallback hits. Within each file the lines appear in source order. Grep uses `path:line:text` for matches, `path-line-text` for context and `--` between disjoint groups. Use plain `grep` for an exhaustive search.

### Where results can be lost

* Greppi keeps a bounded prefix of matches for ranking. Each match contributes up to 512 characters of source. The collection budget starts at 8,388,608 units and accounts for each path, excerpt and 64 units of overhead. A term late in a long line can trigger grep without appearing in the excerpt.
* BM25F weights declarations by 4, paths by 3, ordinary source by 1 and imports by 0.25. Unless the search indicates otherwise, documentation scores are multiplied by 0.15 and test scores by 0.4. The shortlist stops at 12 files, 3,060 hits or 192,000 characters of paths and hit text, whichever applies first.
* The 12 context reads are shared across files. With 12 matching files, only one hit per file gets a surrounding range. If reading fails or a hit changes, Jev can still judge the original matches. Without Jev, Greppi skips context collection.
* Four concurrent requests can process more than four batches. Routing, reading context and scoring have separate deadlines. The three seconds for scoring apply to all batches together. The Bash result's `wall_time_seconds` for a lookup covers grep and output collection. Measure the entire tool call to include routing and scoring.
* If 12 files qualify, the best line from each fills all 12 scoring slots. Use a narrower query or read the file to get more detail.

### What Jev sees

The routing question uses just the explicit question and the lookup command.

> Does answering `question` require multiple rounds of search beyond `command` and its surrounding code?

* True means “The search must follow related code across several files or directories to reach a conclusion.”
* False means “A direct lookup can locate the requested file, declaration, value or behavior in the matches or nearby code.”

For the first candidate line of a search with a question, the relevance check reads as follows.

> Does line `L000` in `document.F0` help with the task in `question`?

* True means “The line locates the requested code or provides evidence needed to understand the answer.”
* False means “The line only shares search terms or adds no useful evidence for this task.”

The line and file identifiers change within each batch. Without an explicit question, the goal field becomes `request` when user text is available, otherwise `command`.

On the lookup route the filter receives the original command, any explicit question, numbered candidate source, up to four recent user requests in order, and up to 500 preceding lines of visible assistant text and tool output. It reads the caller's current branch after compaction and context edits. It excludes thinking, images, system instructions and tool metadata. A worker sees only its own context.

Each long user request keeps its beginning and end within 1,024 characters. The recent assistant and tool text has a separate budget of about 3,072 characters. A batch has up to 192 questions and a 16,000 byte budget for source paths, text and line labels. The question and command each use up to 2,048 characters. Search terms always come from the actual command. The session records each Jev call as `greppi` usage under the classifier model. Explorer records its own work separately. A standalone Bash tool returns combined classifier usage to its caller.

The Bash guidance adapts Claude Code's `tool-description-bash-alternative-content-search.md` and `tool-description-grep-compact-lean-rewrite.md`. The classifier wording adapts Claude Code's `tool-description-grep.md` and `system-prompt-subagent-delegation-cost-guidance.md` for routing, and `system-prompt-agent-thread-notes.md` and `agent-prompt-read-only-search-agent.md` for relevance. The implementation and tests are in `src/core/tools/greppi*.ts` and `test/greppi.test.ts`.
