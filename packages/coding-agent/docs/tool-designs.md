# Harness tool designs

See also [Planning tools](planning.md) and [Codemode](codemode.md).

## Searching with greppi

A recursive search can return thousands of lines. The Bash tool normally shows the tail, so the first definition can disappear. Credne provides `greppi` inside its Bash tool to show a ranked selection of source lines. It uses the installed `grep`. Put `--e` first to get ordinary grep output without ranking or delegation. The single-dash `-e` still introduces a grep pattern.

```sh
greppi -rn 'read_magic' src/
greppi --question 'Where is the auth module?' -- -rni 'auth' src/
greppi -n -e 'read_magic' -e 'MAGIC_PREFIX' src/format.py
greppi --e -rn 'read_magic' src/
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

Greppi can filter searches separated by `&&`, `||`, `;` or a newline, including searches reading a pipe or ending in a `head` or `tail` line limit. One Jev decision covers every search in the script. Each search keeps its own question for ranking. The shell runs the script once, and output from other commands stays in place. Only standalone questions can route to Explorer.

```sh
cd src && greppi -rn 'read_magic' .
git diff | greppi -F 'MAGIC_PREFIX'
```

When another command or a file consumes the search results, it receives the original grep output.

```sh
greppi -rlF 'read_magic' src/ | sort
greppi -rn 'read_magic' src/ > matches.txt
```

Putting `--e` first on any search keeps the script raw without asking Jev. Redirects, substitutions, unsupported pipelines and shell syntax the parser cannot isolate also keep native output. Counts, filenames, quiet checks, byte offsets, NUL output and unrecognized output modes pass through unchanged. When filtering a glob, a brace expansion, an explicit context search or output with filenames suppressed, Greppi ranks the original lines without guessing filenames or reading neighboring files.

For a search with known source locations, Credne adds `-n --null` to identify match locations. It restores the caller's original line and path prefixes before writing the Bash result for programs and any full output file. This requires grep with `--null` support, including GNU grep in Git Bash. Normal Bash output limits still apply. Grep errors retain their diagnostics and exit status. When binary notices accompany source matches, Credne shows a sample of the first notice and ranks the matches without reading neighboring lines. If Jev selects no evidence, the response says that grep matched and still reports success.

### How the filter works

1. Grep runs once. Credne groups the matching lines by file and removes duplicate locations. BM25F ranks up to 12 files by weighting terms in paths, declarations, other code and imports separately. It uses the patterns and either the explicit question or the first line of the latest user request. An exact declaration of a named symbol gets a boost. File arguments can signal interest in tests or documentation, which otherwise receive lower priority. Flags, the command name and pattern file names stay out of the ranking query.
2. Greppi takes one hit from each file in turn. With Jev available, one `awk` process reads up to 50 lines on each side of the first 12 hits through the same Bash backend. It merges overlapping ranges and discards surrounding lines from files whose hits changed. Greppi skips blank lines before scoring.
3. Jev evaluates one independent [Noul question](https://docs.typesafe.ai/primitives/noul) per candidate line. Each question asks whether that line helps with the task. Lines in the same batch share the source context, with literal hits marked `match`. Greppi sends up to four batches concurrently with a shared three second deadline. Every batch goes straight to line scoring, including when the search exceeds 255 lines. See TypeSafe's [reranking](https://docs.typesafe.ai/cookbooks/rerank_typesafe) and [parallel questions](https://docs.typesafe.ai/cookbooks/parallel_questions) examples.
4. Greppi keeps lines scoring at least 0.3. It orders files by their highest line probability, reserves that line from each file, then fills the remaining slots with the strongest evidence across files. It selects up to 12 scored lines. A best score below 0.7 indicates partial evidence. A successful search with no qualifying lines still reports that grep matched.
5. If Jev is unavailable, Greppi shows locally ranked hits. When only part of a search fails, it retains literal hits from the unscored portion alongside the scored evidence. Rejected lines stay out. The response fits up to 50 source lines within 8 KiB, including any fallback hits. Within each file the lines appear in source order. Grep uses `path:line:text` for matches, `path-line-text` for context and `--` between disjoint groups. Use `greppi --e` for an exhaustive search.

### Where results can be lost

* Greppi keeps a bounded prefix of matches for ranking. Each match contributes up to 512 characters of source. The collection budget starts at 8,388,608 units and accounts for each path, excerpt and 64 units of overhead. A term late in a long line can trigger grep without appearing in the excerpt.
* BM25F weights declarations by 4, paths by 3, ordinary source by 1 and imports by 0.25. Unless the search indicates otherwise, documentation scores are multiplied by 0.15 and test scores by 0.4. The shortlist stops at 12 files, 3,060 hits or 192,000 characters of paths and hit text, whichever applies first.
* The 12 context reads are shared across files. With 12 matching files, only one hit per file gets a surrounding range. If reading fails or a hit changes, Jev can still judge the original matches. Without Jev, Greppi skips context collection.
* Four concurrent requests can process more than four batches. Routing, reading context and scoring have separate deadlines. The three seconds for scoring apply to all batches together. The Bash result's `wall_time_seconds` for a lookup covers grep and output collection. Measure the entire tool call to include routing and scoring.
* If 12 files qualify, the best line from each fills all 12 scoring slots. Use a narrower query or read the file to get more detail.

### What Jev sees

For supported scripts and standalone lookups with a previous turn, Jev first answers the following question:

> Would a sample of matches from each greppi call in `command` suffice for its intended use, given `previousTurn`?

* True means “All searches are for inspection. It is fine if some matches are left out.”
* False means “At least one search requires exact results. The agent or a downstream command relies on the matching lines as data.”

`command` is the complete original Bash command, supplied once. `previousTurn` contains only the previous assistant turn's visible text and Bash commands, labeled `assistant:` and `bash:`. It excludes user messages, reasoning and tool outputs. The field is omitted when empty. A score of at least 0.80 allows filtering. A lower score, missing classifier or failed decision keeps raw output. A standalone lookup without a previous turn uses the direct lookup path.

The separate Explorer routing question uses just the explicit question and the lookup command.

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

## Searching the web

`web_search` is a lightweight search. A small model on a Claude or ChatGPT subscription runs the provider's hosted search and returns a list of evidence; the agent then fetches the pages it needs and reads them itself. A session served by a subscription searches on it. Any other session, such as one on an API key, searches on the user's available subscriptions, ChatGPT first, then Claude. [Subscription web search](accounts.md#subscription-web-search) describes which account and model run it.

A written answer from the search model hides which page said what, and the agent cannot check it without reading the pages anyway. So the search model lists sources instead: each entry is a link, a short exact quote when one helps, and a note on what the source is and how it bears on the query.

### The search prompt

The broker builds the search model's system prompt for every request (`searchPrompt` in `broker/src/search.ts`). For the query `node lts` with context it reads:

```
You are a search agent that gathers sources on the internet based on the intended key words "node lts".
Here is a little context from the last turn of the agent: "Checking which Node release is LTS before upgrading."
You are to return a list of evidence with a concise and straightforward annotation on what each piece of evidence is and how it contributes to the search prompt. Include a small exact quote from the source if necessary.
Respond in the format of:
link
exact quote
annotation of what this source is
```

The context is the text the agent wrote in the assistant message that issued the `web_search` call: its text parts, trimmed. Models often call a tool without writing anything first, so when that message has no text, the nearest earlier assistant message of the same turn that has text is used, walking back no further than the user's message. Without either, the second line is left out. Thinking, tool arguments, user messages, tool results and file contents are never sent, and the context has no length limit. Several calls in one message share the same context. A call another tool made, such as a codemode script, uses the message of that tool's call. Workers such as explorer and crazy read their own transcript. The context stays out of the query, so `site:` scoping and filtering see only the query.

### What the agent sees

```
Web search results for query: "node lts"

<the search model's evidence list, whole>

Other results:
- [Node.js 26 release notes](https://nodejs.org/en/blog/release/v26.0.0) (2026-10-28)

Notes:
- removed 1 source outside `site:nodejs.org`; the answer text is unfiltered and may draw on them

This is a lightweight search, fetch the pages to fully read and understand the results yourself.
```

The evidence list is never cut. `Other results` lists the sources the search returned whose URL the evidence list does not contain, once per URL, and is left out when there are none. When the search returns no evidence list, the result says so and lists every source under `Sources:` instead. `Notes` reports what a `site:` or `-site:` filter removed and is left out when nothing was. The closing line ends every result that has at least one source. On Claude, oh-my-pi joins every text block into the answer, so a line the search model writes before searching, such as "I'll search for…", can open the list. On ChatGPT, oh-my-pi's Codex search adds any reasoning summaries the backend returns to the answer text in stream order, usually before the list; the request does not ask for them.

The search prompt, the description's first line and the closing line are the project owner's wording. The current-month line comes from Claude Code's WebSearch description. The implementation and tests are in `src/extensions/web-search/index.ts`, `test/web-search.test.ts`, `broker/src/search.ts` and `broker/test/search.test.ts`.

## Fetching a page

`web_fetch` reads one http or https URL and gives the agent markdown. A raw HTML page is mostly menus, scripts and markup, and every site needs its own handling: a GitHub issue reads better from GitHub's API, a PDF needs text extraction. Credne writes none of this. The account broker reads the page with oh-my-pi's native `Reader` (`@oh-my-pi/pi-natives`), which makes every fetching decision, runs its site readers and converts the result, configured as oh-my-pi runs it: site readers on, no browser, and never a remote reader. No model, account or session is involved.

### The route

The tool connects to the broker as `web_search` does, starting it if needed, and sends `POST /credne/v1/fetch` with `{url}` after the broker's token check. The broker drives the Reader's steps: it sends each request the Reader asks for, follows up to 10 redirects, cuts each body at the step's byte limit and retries once when the step allows it, waiting at most five seconds for `Retry-After`. The Reader asks for at most 50 MiB on every step (pages, negotiation, `llms.txt`, site APIs and user-agent retries), and a step without a limit gets the same 50 MiB, so the largest blob the route returns is 50 MiB, about 67 MiB as base64 in its JSON answer. Content made from a cut body comes back marked truncated. Requests go through the broker's proxy settings, like its usage and model-list requests. A PDF goes through `pdfToMarkdown`. Other binary content comes back as its bytes and MIME type. A read that fails returns the Reader's reason, such as `Could not read https://example.org/x: Failed to fetch URL (HTTP 404)`.

The Reader contacts the page's own host, including `Accept: text/markdown` and `llms.txt` requests there, or the site's own API, such as `api.github.com`, `api.stackexchange.com`, `registry.npmjs.org` or `export.arxiv.org`. Three site readers use third-party services: Reddit links go to `safereddit.com`, then `arctic-shift.photon-reddit.com`; Hacker News links to `hn.algolia.com`; DOI links to `api.crossref.org`. Remote readers such as `r.jina.ai` are never used.

### Local and private addresses

The URLs `web_fetch` reads often come from untrusted pages. Without a check, a link or a public page that redirects to `http://169.254.169.254/` or `http://127.0.0.1:8080/` would make the broker read this machine or its network and hand the content to the model. So before every download, the first URL, each request the Reader asks for and each redirect hop, the broker resolves the host (lower case, without a trailing dot) to all of its addresses and refuses the download when any of them is refused. Refused IPv4 ranges: 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4 and 240.0.0.0/4. IPv4-mapped (`::ffff:0:0/96`) and NAT64 (`64:ff9b::/96`) addresses are judged by the IPv4 address they carry; NAT64 is not blocked outright because on an IPv6-only network every IPv4-only site resolves to such an address. Every other IPv6 address must be global unicast (`2000::/3`) and outside Teredo (`2001::/32`) and 6to4 (`2002::/16`), which leaves out loopback, link-local, unique-local, site-local and multicast addresses. Redirects are followed by hand so each `Location` passes the same check and must be http or https. A refused download ends the call with `web_fetch does not fetch local or private addresses. For a local server, use curl via Bash.` Nothing turns the check off.

A direct request connects to the address that passed the check, with the host name kept for the Host header and the TLS certificate, so a second DNS answer cannot redirect it. Through a proxy the request names the host and the proxy resolves it, because pinning would make the proxy connect to this machine's DNS answer, which can be wrong where only the proxy resolves names correctly. A proxied request is therefore still open to a DNS answer that changes between the check and the proxy's lookup.

### What the agent sees

The full markdown is always saved first, to `pi-web-fetch-<random>.md` in the operating system's temp directory (`os.tmpdir()`), readable only by the user. Every file the tool saves, markdown or binary, is deleted when the session's extension runtime shuts down: on quit, `/new`, `/resume`, `/fork` and `/reload`, and when a worker process shuts down. A file already gone is skipped. Earlier results in a resumed session can then name a deleted file; fetch the page again to read it. A crashed or killed process leaves its files for the system's temp cleanup. The result takes one of three forms.

* Without `keywords`, the text itself, cut at 2,000 lines or 50 KB like a file read. A cut page ends with `[Showing lines 1-2000 of 4120. Full text: <path>]`.
* With `keywords`, the matching lines with their line numbers in the saved file, then `[Showing 3 of 41 lines matching "fs.glob". Full text: <path>]`. With no matching line, the result is only `No lines match "fs.glob". Full text: <path>`.
* For binary content other than a PDF, `[Binary content <url> (image/png, 12.3KB) saved to <path>]`, with the file named by the content's extension.

When the download was cut at the size limit, every form ends with `[The download stopped at the reader's size limit: the saved file holds only the start of the content.]`, including a `No lines match` result, since the missing part may hold a match.

The key word path is Greppi's pipeline over the saved text ([How the filter works](#how-the-filter-works)). A line containing any of the space-separated key words, ignoring case, is a hit. BM25F ranks the hits, Jev scores them together with the five lines on each side of the first 12 hits against the key words, and Greppi's selection keeps up to 12 scored lines within 50 lines and 8 KiB. Hits print as `20:text`, surrounding lines as `21-text`, with `--` between disjoint groups, all in source order. `K of M` counts printed hits against all hits; context lines are not counted. Jev's classifier usage is returned with the tool result.

Jev judges every line on its own, so it can keep a hit and reject every line around it; that hit then prints alone. When Jev is unavailable or scores no line, the result says `Jev unavailable, showing lexical matches` in its details and prints each ranked hit with its five lines before and after, overlapping ranges merged into one group. Greppi's own fallback skips this context because reading it costs a process; here the page is already in memory. When not everything fits in 50 lines and 8 KiB, the strongest hits and their nearest lines come first: BM25F ranks hits within the page by an exact declaration of a key word, then by how many key word terms the line holds, and keeps page order otherwise.

### Limits

The broker gives one read 60 seconds, every request and retry included, and the tool waits 90 seconds for the broker. Each hit contributes up to 512 characters to ranking and scoring, so a key word late in a very long line can match without appearing in the printed excerpt; the saved file has the whole line. A broker started before `web_fetch` existed has no route and keeps running until it idles out; restart it from `/accounts`.

The description and field texts adapt Claude Code's WebFetch tool. The implementation and tests are in `src/extensions/web-fetch/index.ts`, `test/web-fetch.test.ts`, `broker/src/web-fetch.ts` and `broker/test/web-fetch.test.ts`.
