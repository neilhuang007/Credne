# Harness tool designs

Use this page to discuss how a proposed tool should behave before implementing it. Each entry separates the agreed direction from proposals and open decisions. For tools already available, see [Planning tools](planning.md) and [Codemode](codemode.md).

## greppi: a context filter for grep

**Status: design only.** `greppi` is not an installed command. The inputs and commands below illustrate the routing contract, not a finished CLI.

### What greppi adds to grep

1. **One optional input: a question.** The main agent can attach a question to an ordinary grep command. The wrapper uses it to choose lookup or Explorer; it never passes the question to `grep` as a search pattern. Without a question, the command takes the grep route directly.
2. **One output filter for source excerpts.** After grep finds matches, BM25 shortlists excerpts and Jev selects the lines that help with the task. This layer runs whether or not the agent supplied a question. The harness supplies task context automatically; there is no second input for keywords or context. The filter changes what the agent reads, not grep’s exit status or the bytes passed to a pipe or redirected to a file.

### Terminal contract

`greppi` is a wrapper around the installed `grep`, invoked through the agent’s existing shell tool. Start with a valid `grep` command and change only the executable name. There is no JSON tool call, required `pattern` field or separate keyword list. The shell handles quoting, redirects and pipes as usual. On the grep route, pass the original grep arguments and stdin to the actual executable in the caller’s working directory. The host grep owns pattern syntax, options, file traversal, diagnostics and exit status; do not translate the request into ripgrep or implement a subset of grep flags.

```sh
greppi -rn 'read_magic' src/
greppi -n -e 'read_magic' -e 'MAGIC_PREFIX' src/format.py
git diff | greppi -F 'MAGIC_PREFIX'
greppi -rlF 'read_magic' src/ | sort
```

### Routing contract

An optional wrapper-only question lets the main agent request routing before grep runs. For example: `greppi --question 'How does this error reach the UI?' -- -rn 'read_magic' src/`. This illustrates a wrapper prefix; the exact prefix syntax is not settled. In this form, everything after the separator belongs to grep. Without a wrapper prefix, the entire argument list belongs to grep, including its own `--`, repeated `-e`, or a pattern file supplied with `-f`.

| Caller and input | Route |
| --- | --- |
| Main agent or subagent, grep arguments only | Run the fast route directly. No routing question and no delegation. |
| Main agent, question attached to a grep command | Classify the question as **lookup** or **trace** before searching. A lookup executes the supplied command; a trace gives Explorer the question and the command as its starting point. |
| Subagent, `question` supplied | Question mode is unavailable. Reject the call without routing or delegating; the subagent can retry with a grep pattern. |

The routing decision is: **Can one concrete grep search produce the requested result, or must someone follow what a match leads to and decide where to look next?** A lookup takes the fast route. A trace goes to Explorer with the original question and any supplied search hint. The distinction is the work needed, not whether the question starts with “where” or asks for file paths.

- **Lookup:** “List every file containing `read_magic`.” One literal search gives the requested paths. “Show the definition of `read_magic`” is also a lookup, but the output is source lines.
- **Trace:** “Which files take a malformed header from `read_magic` to the error shown to the user?” The output is still paths, but finding them requires following calls and error handling. One grep result cannot establish the answer.

**Recursion boundary:** The harness exposes only grep mode to every subagent, including Explorer. Explorer may issue several grep-mode calls as it follows the pipeline. Those calls may use Jev to filter results, but cannot dispatch another Explorer. Caller identity comes from the harness, not a model-supplied flag. This restriction applies to `greppi`, not to the subagent’s other tools.

### Fast route: grep first, then filter

1. Execute the caller’s grep request, not a model-written substitute. A small model never has to invent keywords. A grep error is reported as a grep error, not interpreted as a lack of relevant evidence.
2. For source excerpts, group nearby matches and use BM25 (a keyword relevance score) to shortlist candidates when needed. Keep paths and original line numbers. The proposed source window is up to 50 lines above and below a hit.
3. Ask Jev which candidates help with **this task** and which lines within them are worth returning. A candidate can be rejected entirely: the highest-ranked line in an irrelevant passage is still irrelevant. Render kept lines in source order and mark omitted runs with `[...]`. Report when a shortlist or output cap made the search partial.

**Trim what the agent reads, not what another program consumes.** If `greppi -rlF 'read_magic' src/ | sort` runs, `sort` must receive every path grep wrote, not a ranked subset or `[...]`. Counts, quiet checks, byte offsets and NUL-delimited output likewise keep their grep meaning. Trimming is for source excerpts presented to the agent. A grep hit that Jev discards is still a hit for the process exit status. An empty Jev selection is not grep’s “no match.”

### What Jev uses to judge a match

The routing question (“lookup or trace?”) and the filtering question (“which evidence helps?”) are separate decisions. On the fast route, the harness supplies the filter with:

- **The combined user prompt:** the request for the current task together with applicable user follow-ups, preserving corrections in order. If present, the model’s `question` is the narrower purpose of this search, kept separate from the user’s words.
- **Up to 500 preceding lines of visible context** available to the calling agent immediately before this tool call. Use the current branch and context, not unrelated session history. Keep message roles distinguishable from tool output. This is not private model reasoning, and it is not 500 surrounding lines of source.
- **The actual grep request and candidate source:** pattern, flags, path, match locations and numbered context. Conversation explains why to look; source is the evidence for what to return.

For example, an Explorer could run `greppi -rn 'read_magic' src/` without a wrapper question. If its task and recent visible context say “find where malformed headers are rejected,” Jev can keep the comparison and error line even when neither repeats `read_magic`. If the task instead says “inventory every caller before renaming it,” pruning callers as uninteresting would defeat the search. These examples describe the judgment, not final classifier prompt wording.

### Decisions still open

- **Where trimming happens:** How does Credne identify output intended for the model rather than a pipe, redirection or other machine consumer? Captured agent output is often not a TTY either. How do we collect nearby source lines for filtering without changing grep’s output format or consuming stdin twice?
- **Question routing:** What wrapper prefix is unambiguous? What does the caller see when routing is uncertain, grep finds nothing, or Jev is unavailable? A shortlist miss is not proof that the code does not exist.
- **Context transport and budget:** How does a shell-shaped call receive caller identity and visible context from the harness? How are the combined prompt and 500-line suffix bounded in bytes or tokens, deduplicated, and handled after compaction? A single tool-output line can be large. Subagents should not acquire parent history that was never passed to them.
- **Scoring and evaluation:** Choose shortlist size, window overlap, per-line thresholds and readable output size by comparing plain grep, command-only filtering, and task-context filtering on the same searches. Measure correct paths and evidence lines retained as well as bytes returned, input sent to Jev, and latency. TypeSafe’s [reranking cookbook](https://docs.typesafe.ai/cookbooks/rerank_typesafe.md) covers the shortlist; its [line-search cookbook](https://docs.typesafe.ai/cookbooks/semantic_find.md) separates answer existence from relative line scores.
