# Kepos web application

Kepos has three React and TypeScript entries. The static site runs independently of the owner and guest servers.
The existing Node HTTP listeners own the local model and filesystem APIs.
They serve the built pages directly. There is no additional web service,
server-side rendering, client-side router or CDN.

## Interface language

The three entries share [one language store](src/i18n/index.ts) and a
[Simplified Chinese catalog](src/i18n/zh-CN.json). Russian UI copy serves
as the message key. Use `tr('Настройки')` for literals. TypeScript checks
that a translation exists. Use `uiText` only for known display labels or
errors from a separately versioned host. Keep message bodies, filenames,
model output and user-created names outside the translation layer.
Translate progress labels with [stageLabel](src/i18n/stage.ts) at display
time. Keep filter keys and server payloads stable across languages.

The browser stores only the language code in `kepos.language`. A saved
preference wins over the browser locale. Root components and memoized
views subscribe with `useLanguage()` so the change takes effect without
remounting the session. Include the language in memo dependencies when
computing localized text. Tests cover catalog lookup, live switching,
blocked storage and the Chinese mobile welcome screen.

## Personal models

Build the web client and Rust relay together with `make kepos-build kepos-relay`.
A launcher supplies one primary adapter and up to 15 optional adapters on the same
personal computer. Pass a unique, stable display name in `computer`. Each adapter
binds a single Ollama tag and digest and supplies `check(signal)`, `loaded()` and
`generate(messages, options)`. Validate the local build again inside `generate`.
Give all adapters the same `contextSize` and support the primary adapter’s
structured output and attachment capabilities. Set `thinking: false` for a
model without a thinking mode.

```js
const gpu = {
  ...primary,
  computer: 'Studio · RTX 4070',
  label: 'Gemma 4 26B · Q4_K_M',
  alternatives: [{ ...mtp, label: 'Gemma 4 26B · MTP' }],
}
const app = ekzaServer(dir, gpu, access)
```

Here `primary` and `mtp` are already bound to their respective builds. The
launcher owns the allowlist. Restart it after editing the list. An approved
build that finishes downloading can be discovered with **↻**. An unavailable
adapter is omitted from the catalog. Requests cannot supply an Ollama URL or
change another tab’s model. Keep guest traffic pinned to the original guest
adapter and restrict it to `/temporary` in the launcher.

## Owner file actions

Build the Ekza adapter with `make kepos-build kepos-relay`. Import
[`ekzaServer(dir, gpu, access)`](../kepos/ekza.mjs) from the personal launcher.
Supply a positive integer `gpu.contextSize`. The launcher authenticates each
request and passes one device to [the Rust owner](../../kepos-core/src/store/native/relay.rs)
over private pipes. Only the injected GPU receives inference requests. A
missing binary, an occupied profile or an unavailable device fails closed.
New versions of the launcher must ship the matching `kepos-native` binary.
The host cannot share a live profile with another owner. Stop the previous
owner before switching launchers. File actions require the separate
`branchAgent: true` option.
Remote catalogs advertise `remoteCore: {version: 1, engine: "rust", treeShape: 1}`.
An authorized branch agent may also receive `remoteCore.branch` with
`editVariants` and `draftProfiles`. Remote clients ignore desktop tools and
jobs even if the relay includes them. Older hosts use client-side tree layout.

A permanent local owner conversation has a full [workspace](../../kepos-core/src/store/native/workspace/mod.rs). Both `/catalog` and `/list` advertise `turnProtocol: 1` and `agentAvailable: true` on this host. [Threads](src/state/threads.ts) snapshots the branch, model, mode, limits and file dependency at submission. The composer can change modes independently while a response streams.

A personal Ekza launcher can opt in to a narrower workspace with `ekzaServer(dir, gpu, access, { branchAgent: true })` and an owner-only relay that forwards `/turn`. The adapter must support host-defined structured output and a bounded context. The Ekza client requires all three catalog fields `agentScope: "branch"`, `agentAvailable: true` and `turnProtocol: 1`. Only Agent uses `/turn` with a model approved by the host. Chat uses `/send`, including on older hosts. An agent error never triggers a retry as chat. This scope grants list, create, edit and isolated checks in the current branch. It excludes home paths, the manual editor, file sets, background jobs and shell access. File receipts are process-local.

The local client posts to [`/turn`](../client/turn-protocol.mjs) with a fresh UUID in `requestId`, `protocol: 1`, conversation ID (empty for a new conversation), branch, model, question, thinking flag and one of these selections.

- `{"mode":"chat"}` sends the question directly to the text generator. It cannot include an attachment or strategy.
- `{"mode":"agent","strategy":"repair","maxRepairs":1,"checkSeconds":2}` allows one supported action. A managed file can be referenced by `target: {name, version}`. Only the host can authorize it.
- Explicit manual review still uses `/send` with `file` and a separate confirmation at `/files`. Old clients cannot request automatic actions through `/send`. A new local client never retries a `/turn` request through `/send`.

The [NDJSON stream](../../kepos-core/src/store/native/generation/project.rs) numbers events from 1. Check the request ID, sequence, branch, mode and terminal receipt before progressing. The saved `execution` contains only mode, outcome and optional operation and check status. Only a `completed` receipt advances the queue. A `failed` or `needs_input` receipt pauses this branch. A missing receipt after an action requires manual reconciliation. The session remembers up to 128 recent request IDs and can replay a matching latest answer without repeating the action. Restarting or evicting an ID ends that protection. The queue lives in the tab.

### Agent execution

1. [Intent checks](../../kepos-core/src/store/native/generation/project.rs) restrict the operation to the current user message and its explicit or authorized destination. The [harness](../../kepos-core/src/store/native/generation/agent/mod.rs) asks the selected local model to choose that operation or decline it. The model returns typed JSON. Neither generated text nor imported history can select a path or a shell command.
2. A tool prepares a synchronous publication callback. For create and edit, a private generation supplies the whole source. [Launch checks](../../kepos-core/src/store/native/generation/agent/check.rs) run a disposable copy under macOS sandbox-exec. The runner limits output to 128 KiB, samples resident memory every 100 ms against 256 MiB and stops after the chosen 1, 2, 3 or 5 seconds. Memory sampling is best effort. A failed check can feed a diagnostic and draft back to the generator.
3. The server streams `stage` events separately from answer text. After the stale-turn guard, the callback publishes a checked version and returns a short receipt. Only the receipt goes into the answer. The client fetches source on demand through the local file API. Filesystem publication and the SQLite commit are separate operations.
4. To extend the registry, add a user intent rule, a routing description and a bounded handler. Test refusal, cancellation, conflicts and output redaction. Run `make kepos-test` and `make kepos-browser` from the repository root.

On macOS the [Python launcher](../../kepos-core/sandbox/pty.py) allocates a fresh PTY before replacing itself with the sandbox launcher. The parent PID remains the monitored process. An output relay drains the master, with no connection to the owner's keyboard. The sandbox allows terminal control only for that slave. For interactive Python games a blank screen or early exit fails the default startup check.

The local Rust mode adds a fixed `d`, `q` check for newly generated Python terminal games with launch permission. Only the relay owns the extra pipe carrying input boundaries. The [screen comparison](../../kepos-core/src/screen.rs) ignores pure cursor changes, styling and identical repaints. It can observe a change after the key but cannot distinguish every timed animation from a response to input.

The host retains up to 64 recent file receipts in memory. A failed first creation without another attachment may grant a single continuation on the next turn of the same branch. The host rechecks the original destination with create-only semantics, even if the follow-up says “edit”. A failed draft is discarded. After a restart the user can restore the original question to the composer and submit it again.

For saved Python and JavaScript files the host adds a display-only `activeFile.command` to the local response. The UI copies it on demand. A tab keeps only the receipt turn ID in session storage and may include it as `fileTurn` on `/read`. The server matches it to a branch-local turn before returning the attachment metadata. A new send passes only the name and version. The workspace rechecks file identity and contents before editing. Detaching removes the tab's reference.

The owner keeps [strategy preferences](../client/strategy-settings.mjs) under `kepos.agent.v2`, migrating validated limits from `kepos.agent.v1`. Every new branch and reload begins in Chat. Agent strategy `once` stops on the first error. The `repair` strategy allows 1–5 additional attempts. Unsupported settings fail before inference. See [execution strategies](../kepos/strategies/README.md) for the contract, stopping conditions and an extension example.

### Python repair requests

The [traceback parser](../../kepos-core/src/store/native/workspace/picker.rs) accepts a single terminal failure with an edit request outside the log. The router sees the user's instruction. The generator gets the exception, up to eight frames for the entry script, the current source and the requested change. No terminal command is replayed. A matching active file remains pinned to its version.

After a restart the local owner can reconnect a home script from a saved Agent turn with outcome `needs_input`. The client sends `{action:"chooseProgram",id,branch,turn}` to `/files`. The host derives the requested program from the turn, opens a native picker on the host and requires an exact match. Recheck the branch, file identity and version before using the grant. Only a managed reference is returned. The UI restores the draft without submitting. Imported text alone, the journal and remote sessions cannot grant access.

## Local host tasks

Only the primary local owner listener advertises `ownerTasks: 1`. Its authenticated [task client](src/api/tasks.ts) uses the same session and origin checks as the local conversation. Remote, guest and static adapters have no access. Never replay a rejected task through a different route.

| POST route | Action | Contract |
| --- | --- | --- |
| `/jobs` | `submit` | Send a complete `request` in the local turn format. Optionally add a UUID `group` to chain questions before the first conversation ID exists. A file dependency can reference a preceding job via `dependsOn`. The response contains `job`. |
| `/jobs` | `list`, `events` | List returns `jobs`. Events takes `requestId` and the last seen `after` sequence number. Read `job`, `events` and `reset`. On reset discard local partial text and render the snapshot. Read the stored answer by conversation, branch and turn. |
| `/jobs` | `cancel`, `resume`, `remove` | Specify `requestId`. Resume a paused job with `confirm: true` only after review. Cancel active work before removal. Removing a log entry preserves chat history. |
| `/jobs` | `inspect`, `checked` | Inspect reports unresolved file versions. After manual review, send `requestId` and `confirm: true` to clear the warning. No files are modified. |
| `/file-set` | `plan` | Send an Agent `request` without `target`. Optionally include 2–6 flat `names` for the branch. Returns proposed names, usage and a plan token. |
| `/file-set` | `prepare`, `progress` | Send the plan token, reviewed names and `confirm: true` to prepare. During generation poll progress by plan token. The result contains a new token, an immutable before/after preview, static checks and total usage. |
| `/file-set` | `publish`, `discard` | Publish accepts only the new preview token and `confirm: true`. The host revalidates the conversation path and file identities. Discard takes the token and drops the preview. |

[Background jobs](../../kepos-core/src/store/native/background/mod.rs) run serially through the normal owner runtime. The host retains 64 jobs for up to seven days. The last 128 events per job are available in memory. Up to 16 lifecycle records survive restart. The job store never persists token deltas, model thinking or generated source drafts. Jobs include the user's prompt, settings and target version, so protect the local database like chat history. A queued job requires confirmation after restart. An interrupted job with no receipt becomes unknown. A stored path cannot grant authority to edit.

The [publication journal](../../kepos-core/src/store/native/workspace/publication.rs) records original and proposed hashes before touching disk. The receipt is bound to the turn in the same SQLite transaction. Existing folders can have a partial publication after a crash. Inspection compares each version, without rollback or automatic retry. Multi-file checks never run the proposed code.

## Removing an exchange

The owner client posts `{id, branch, turn, confirm: true, notes, last}` to `/delete-turn`. The browser-only client uses the same conversation operation. Never fall back to `/delete` on older hosts because that route can remove a whole branch or chat. The request includes every attached note ID and whether the confirmation covers deleting the only pair in the chat. The transaction verifies both, checks the turn belongs to this branch and rejects fork anchors. It returns the updated branch view or `{deleted: true}`.

The next prompt uses the surviving path. Generation that started on a different path cannot commit. Pruning drops topics whose source questions disappeared. Handwritten labels and older titles of unknown origin are preserved.

## Live generation details

The local owner UI sends `thinking: true` at the top level of `/turn` by default. Older three-field preferences retain their strategy and limits. Requests without an explicit true value keep their previous behavior. The server skips thinking for budgets below 1,024 tokens. It keeps internal generators, temporary chats, guests and remote sessions separate.

- For ordinary replies the [local adapter](../local.mjs) forwards an available Ollama `message.thinking` or llama.cpp `delta.reasoning_content` as NDJSON `{thinking}` events. It never interprets Markdown or tags inside `content` as metadata. The server limits the side stream to 16,384 UTF-16 code units and marks truncation with `truncated: true`.
- For file creation and edits, the question-only router can add a short `{plan}` label before opening a file. This is display text. Only the validated tool choice controls execution. Drafts publish throttled `{characters}` counts under the current `{stage}`. A new attempt starts a new counter. No file body or repair prompt is streamed.
- [Answer](src/state/answer.ts) publishes immutable detail snapshots independently of answer Markdown. [Threads](src/state/threads.ts) caches up to 64 recent traces in tab memory, keyed by conversation and turn. They never enter the serialized conversation, clipboard action or future context.

## Optional AirLLM host

The [CPU launcher](../../air-runner/README.md) serves the same static site on
127.0.0.1:8181. It marks its own copy of the HTML with `data-airllm` so the
connection form offers AirLLM on that origin. The model endpoint accepts
same-origin requests, one generation at a time. The public site and the
owner application do not probe that port.

## Public site

`make kepos-web` serves only `dist/site` at http://127.0.0.1:4173/. The public [GitHub Pages site](https://wotori.github.io/Kepos/) uses that directory as the root of the separate `gh-pages` branch. A push to main alone does not redeploy it. Only the static HTML, hashed assets, icon and .nojekyll belong on that branch.

The [browser adapter](src/site/client.ts) uses [browser conversation operations](../client/conversations.mjs). A per-tab in-memory map is the default. On the welcome screen, **Сохранять беседы в браузере → Открыть историю браузера** explicitly opens [IndexedDB](src/site/storage.ts) and the offline library. Repeat this action after reloading. Browser storage belongs to the entire origin, including other pages on the same GitHub Pages host. The adapter reads a snapshot into memory, queues local mutations and commits just the changed chat or project catalog before acknowledging success. A revision check aborts a stale tab's write. Reload and reopen the library to pick up external changes. The model endpoint and key are held separately in memory. No host sync or cross-device recovery is provided.

The [transport](src/site/local.ts) restricts requests to 127.0.0.1, omits cookies and refuses redirects. No local model requests occur before connection. The API server must allow the exact page origin. Trust all projects on that origin before granting access. Browser local network rules may also require a permission prompt. Use a local server you trust, since a proxy can forward prompts elsewhere. The desktop-only KaTeX and Mermaid runtimes are absent from this bundle.

| Server | Default loopback port | Model discovery | Streaming reply |
| --- | ---: | --- | --- |
| Ollama | 11434 | `GET /api/tags` | `POST /api/chat` (NDJSON) |
| LM Studio | 1234 | `GET /v1/models` | `POST /v1/chat/completions` (SSE) |
| llama.cpp | 8080 | `GET /v1/models` | `POST /v1/chat/completions` (SSE) |

The public client accepts ports 1024–65535. Only the two Chat Completions adapters accept a local bearer key. The first request lists models. Sending a question includes the system prompt and up to 12 earlier exchanges on the selected path. Switching backends preserves that context until the visitor starts a fresh conversation. See [setup](../../../README.md#kepos-web).

## Owner bookmarks

[links.mjs](../client/links.mjs) accepts `/?chat=<id>&branch=<branch>&turn=<id>&side=answer`. The branch defaults to `root` and the message is optional. [Bookmarks.tsx](src/owner/Bookmarks.tsx) synchronizes browser history on chat changes and uses the normal authenticated read operation. The feed mounts the target page before scrolling. A link to an inherited turn keeps the viewing branch. A missing message falls back to that branch with a notice. The initial launch fragment is removed separately, and the remote client ignores URL credentials. Bookmarks do not survive deletion or an export/import cycle that replaces IDs.

## Tree exchange

[TreeTransfer](src/owner/TreeTransfer.tsx) uses the same two operations in both clients. The desktop listener requires the owner session and origin for `POST /tree/export` with `{"id":"…"}` for v1 or `{"id":"…","view":{"layout":"lines","structure":"topics"}}` for v2 and `POST /tree/import` with the document as its body. The optional view requests cited ideas and existing topics. Without a saved grouping the export uses `original`. Only import accepts a larger body. It validates before saving and returns the new root target. The guest listener exposes neither operation. The static adapter handles both operations inside the tab. In temporary mode, download the file before reloading.

The [adapter](../client/tree-transfer.mjs) remaps IDs and selects allowed fields. The portable [tree module](../tree/README.md) owns the versioned format, ancestry, model context, topology and geometry. Use `make kepos-tree` to build a local ESM tarball with declarations. Only trusted modules registered in [visualizers.ts](../tree/visualizers.ts) run in the app. They receive topology and idea counts. The React view joins geometry to private reader data by node ID.

## Development loop

From the repository root on macOS with Node.js 22.12+ and npm, run
`make kepos`. Keep the terminal open. Stop with Ctrl+C and rerun after
editing. A new process serves a consistent set of assets. An already open
tab continues to use its original server. Save unfinished drafts before closing it.
The launcher enables the SQLite flag on Node 22.12. For direct scripts or
test commands on 22.12, set `NODE_OPTIONS=--experimental-sqlite`. Newer Node
versions may print an experimental module warning at startup.

| Command from the repository root | What it checks |
| --- | --- |
| `make kepos-build` | Prepare locked dependencies, type-check the app and tests, build three pages and the diagram frame |
| `make kepos-test` | Build and run TypeScript, HTTP, storage, runner and isolation tests |
| `make kepos-browser` | Build and run Playwright in installed Google Chrome, headless |
| `make kepos-bench` | Measure list, branch and send latency with SQLite and a simulated provider |
| `make kepos-bench-ui` | Time chat opening through the local HTTP server and layout in Chrome |
| `make test` | Run `kepos-test` plus the Python and Rust suites |

For individual checks after preparation, run `npm run check` or `npm test`
in this directory. For a single browser case use
`npm run test:browser -- -g 'guest joins'`. The browser checks use temporary
conversations, an injected model, in-memory model controls and loopback listeners.
They do not open an invitation on your LAN or require weights. To use an
already installed Playwright Chromium instead of Chrome set `KEPOS_BROWSER=chromium`.

The launcher runs `node web/build.mjs --ensure` before starting the owner
server. A source, lockfile or generated-output change triggers a rebuild.
With a matching `dist/build.json` the launcher needs neither npm nor a registry.
The first build runs `npm ci` with lifecycle scripts disabled using
`~/Library/Caches/Kepos/npm`. Have network access or a populated cache ready.
The build artifacts, package install and browser test output are ignored by Git.
The app uses React, React DOM and React Flow. The owner page loads the map on demand. Vite, TypeScript, formatting,
test runners and types are development tools.

## Where to change things

| Concern | Entry point |
| --- | --- |
| Palette and text settings | [owner/main.tsx](src/owner/main.tsx), [style.css](src/style.css) |
| Owner composition, theme, dialogs and model selection | [owner/main.tsx](src/owner/main.tsx), [useModels.ts](src/owner/useModels.ts) |
| Thread navigation, drafts, note queue and interrupted requests | [state/threads.ts](src/state/threads.ts) |
| Conversation map, branch layout and viewport | [graph.ts](src/state/graph.ts), [ConversationMap.tsx](src/owner/ConversationMap.tsx), [MapCanvas.tsx](src/owner/MapCanvas.tsx) |
| 3D tree, camera and projected SVG curves | [growth.ts](../tree/growth.ts), [crown.ts](../tree/crown.ts), [TreeCanvas.tsx](src/owner/TreeCanvas.tsx), [treeCamera.ts](src/owner/treeCamera.ts), [treeView.ts](src/owner/treeView.ts) |
| Question rail, selective rendering and range restoration | [Feed.tsx](src/owner/Feed.tsx), [selection.tsx](src/owner/selection.tsx) |
| Typed owner operations and stream decoding | [api/owner.ts](src/api/owner.ts), [api/transport.ts](src/api/transport.ts) |
| Guest UI and invitation exchange | [guest/main.tsx](src/guest/main.tsx), [guest/client.ts](src/guest/client.ts) |
| Tables, inline notation and incremental parsing | [markdown](src/markdown) |
| Expression grammar, canvas drawing and controls | [math](src/math) |
| Local HTTP, remote access and guests | [Web host](../../kepos-core/src/bin/native_web/mod.rs) |
| Requests, task queue and cancellation | [Owner](../../kepos-core/src/store/native/mod.rs) |
| Branch history, notes, context and persistence | [Store](../../kepos-core/src/store/mod.rs), [generation](../../kepos-core/src/store/native/generation.rs) |

Add owner operations to the typed owner API and the authenticated owner
handler. Guest routes have a separate allowlist and credential. A guest
listener only serves the guest build and logo. Its one-time invitation is
exchanged for a tab credential on explicit join. The original link, owner
session and local file paths must stay out of prompts, client bundles and logs.
Guest traffic is plain HTTP for trusted LANs only.

The server emits one JSON object per line. Each `text` event is a delta.
A final `id` with `turn` confirms owner persistence. A guest receipt only
has `id`. A missing receipt leaves persistence unconfirmed. Check stored
history before retrying an interrupted action. Use one
foreground operation per server. Within a conversation, the tab serializes questions
in submission order. A new chat's jobs share the target that receives its first saved ID.
Each job owns its model options and stream even
when the reader switches branches. Returning to a path restores its local draft
and pending reply, and reads completed turns from storage. An annotation on a pending answer waits for
its permanent turn ID. Creating a branch reuses the normal send path, including
the model memory guard. A rejected question returns to the input if the draft is empty.

The owner and static web composers enqueue follow-ups with Ctrl+Tab, Ctrl+Enter,
⌘Enter or the queue button. The browser may reserve Ctrl+Tab. On dispatch each job
reads the committed branch context. Local edits keep their submitted file version
or depend on one specific preceding task. A missing or mismatched file, a missing
receipt, a failed action or a request for clarification pauses this branch.
Other branches keep running. Waiting questions stay in
tab memory and are discarded on reload. Completed answers use the configured store.

The owner store publishes immutable snapshots through `useSyncExternalStore`.
Only the active answer subscribes to token updates, at most once per animation
frame. Complete Markdown blocks are memoized. The open suffix may still become
a table, emphasis or code block. Model text is passed as text nodes. Graphs use a
bounded expression grammar. Mermaid runs inside an isolated sandbox with a
separate classic script. The guest sees source for diagrams and plots.

## Branches and ideas

The optional `folder` of a fork records where it was created for breadcrumbs,
sidebar grouping and subtree removal. `parent` and `at` still locate the
source turn for context, graph edges and jumps. Old records use `parent` for both.

The owner requests `/graph` with `withThoughts` to include top-level private
notes and cited ideas. Compact graphs omit both. The authenticated `/ideas`
operation and static tab client share [ideas.mjs](../client/ideas.mjs).
They read one answer, validate exact quotes and re-read the conversation
before saving `turn.ideas`. An empty array means processed. No generated
summaries or note bodies enter chat prompts. The tree attaches separate
leaf geometry to existing edges without changing question or fork counts.

## Directions

[Local keyword rules](../client/directions.mjs) suggest activities and subjects from
questions, tree and fork titles and saved topic labels, including older trees.
No model request is needed. The SQLite repository backfills missing summary
projections on open. Both storage adapters return `directions: {goals, areas,
manual?}` per tree in `/sessions`. The UI also counts project membership as
**Проекты** for automatic assignments and expands subject parents once per tree.
The garden shows matching trees and all their questions, including forks.
Counts are conditional on other filters. Groups overlap.

Owner `POST /directions` takes `{id, value: {goals, areas}}` for a whole-tree
override or `{id, value: null}` to resume suggestions. Goals use the shared
vocabulary. Areas may include custom labels of up to 48 characters, up to 32
entries in total. These settings stay outside prompts and portable trees.

## Reflection

[Chat reflection](src/owner/ChatReflection.tsx) runs from a root conversation’s
history menu using the selected model. The request targets the menu’s chat ID
and leaves the active conversation and draft alone. The history indicator and
updates filter use saved topic sizes. A filled circle means full coverage, a ring
means some questions remain. Trees without saved topics show no marker.

[Reflection](../client/reflection.mjs) sends bounded, numbered questions to the
selected model only after a manual request. The owner route `/reflect` shares
the extraction lock, abort handling and memory checks with `/ideas`. The static
client runs the same validator in its tab. Both clients return existing topics
immediately when every turn ID is assigned. For partial coverage, the model
receives only unassigned questions, numbered locally, plus the saved titles
and the nearest known topic number on the branch or its fork anchor. A title
match appends turn IDs in conversation order and preserves the original labels.
Only a complete partition of the new questions within the twelve-topic limit
is accepted. Before saving, the job rechecks both the questions and the prior
grouping, so a stale response cannot overwrite a more recent one.

The detailed graph returns
topic titles, local turn IDs and optional classification fields. Each topic can
have a broad `category`, a `type` from the task vocabulary and up to three
`tags`. The model receives no vocabulary from other conversations. Invalid
optional labels are ignored. A topic extended after creation records the initial
turn IDs in local `sources` for pruning. Portable v2 topics retain only titles
and turn references. Imported topics initially treat all members as sources.

The shared summary cache also holds a projection for the owner's `/sessions`
and the standalone tab. Reflected chats include `labels: {categories, types, tags}`
with string arrays. Topics without tags contribute their titles, including
older and imported topics. The legacy list still exposes counts only.
[LibraryFilter](src/owner/LibraryFilter.tsx) indexes these labels across projects,
folds case and Russian ё/е, and counts each chat once per label. History and
both garden views share the current selection in React state. Filtering never
calls a model or rewrites files.

[Topic layout](src/state/graph.ts) keeps original turn and branch IDs for
navigation while projecting separate columns from a common geometric base.

## Projects

[Project labels](src/owner/Projects.tsx) filter a single chronological history.
[Chronology](src/owner/chronology.ts) sorts by the original `createdAt` timestamp
and breaks ties by ID. The sidebar groups by local calendar day and marks
`estimatedDate` with ≈. The repository's modification order stays independent.
Projects can be combined with title searches and topic filters. Each root
appears once with its original branches.

The
[shared catalog](../client/projects.mjs) uses the owner-only `POST /projects`
route or the standalone browser repository. The operations
are `create` (name), `rename` (id, name), `move` (chat, id, with an empty id
to clear the label), and `remove` (id). The first send in a new conversation may
supply a project ID. The saved conversation keeps that ID across all forks.
`/sessions` returns the project list and conversation summaries together.

The owner stores the ordered project catalog in SQLite. Names never become paths. Deleting a project
removes its catalog entry only. A conversation with a missing or unknown
project ID appears in general history, including on older installations or
when the catalog is unreadable. Recreating a name gets a new ID.
Projects are excluded from model context and portable tree documents.

## Conversation garden

The history button loads [Garden](src/owner/Garden.tsx) on demand. The owner and
standalone clients share the same summary format. Each summary includes the total
question count. Each branch adds its own question count and `forkAt`, the one-based
position in its actual parent. [Garden layout](src/owner/gardenLayout.ts) reconstructs
the topology and projects the map's crown geometry without fetching individual
messages, graphs or notes. A project label never changes a fork position.
Only nearby rows draw SVGs at normal zoom. **Весь сад** fits the whole collection.

**Ветер** applies a [small cantilever deflection](src/owner/gardenWind.ts) to
the shared spline points before projection. The roots and labels stay fixed.
A single [animation clock](src/owner/useGardenWind.ts) updates visible crowns
at up to 30 fps. Very small trees stay still. The toggle stores a browser
preference, and reduced motion starts the garden still. Wind never changes
tree documents, camera pose or exported geometry.

Selecting a tree opens a [read-only preview](src/owner/GardenPreview.tsx).
Only the selected path is requested via `/read`. The preview uses its own state,
renders up to eight saved exchanges at a time, and displays the source quote
instead of repeating inherited messages. It does not render private notes,
activate interactive diagrams, start inference or navigate the main thread.
The standalone client reads its browser repository through the same interface.

[3D garden](src/owner/GardenScene.tsx) reuses the tree orbit camera. Its
[layout](src/owner/gardenSpace.ts) groups summaries by browser-local day, newest
nearest the camera. `createdAt` is the time of the first question or import in
Unix milliseconds. For legacy chats the owner uses file mtime and sets
`estimatedDate` during migration.
Neither field is exported.

## Removing a fork

The branch bar, garden, original map and sidebar use a shared confirmation.
[Subtree membership](../client/subtree.mjs) follows the history folder when
present, otherwise the message parent. The client sends the affected branch IDs
and question count in `cut` with the existing confirmed `/delete` request.
The shared store checks both against the current conversation before saving
and rejects a cut targeting the root. Changes to note content or titles alone
do not invalidate the count. Removing a fork clears topics derived from removed
sources. Other topics retain surviving members while the chat has at least
two questions, the minimum for reflection and portable topic groups.
The main conversation can still be removed separately from its history menu.

## Data and limits

### Repository API

The [Rust owner](../../kepos-core/src/store/native/mod.rs) opens one SQLite profile.
Read [the core API](../../kepos-core/README.md) for branch selection, write
preconditions, task receipts and recovery. The [static site](src/site/client.ts)
uses a separate [browser repository](../client/repository.mjs) with memory or
IndexedDB. It has no access to the owner's database or tools.
### Mobile clients and temporary chats

The [Android and iOS clients](../../../mobile/README.md) load the same owner
build from the personal Tailscale listener. They reuse its pairing flow, session
header and streamed responses. The configured origin is part of each build.
The pairing code and the conversation database stay out of the packages.

The owner-only `POST /temporary` accepts a question, model, reply length,
memory policy and up to 12 previous question/answer pairs from this dialog.
The runtime builds the roles itself and uses the same generation lock and
memory checks as `/send`. The stream ends with a temporary receipt. It never
starts a repository turn, writes a title or updates the search index. Closing
the modal aborts the request and unmounts the transcript. A model provider or
input method could keep its own logs.

### Migration and recovery

Stop all older owner and remote processes before launching the new version.
The owner and personal Tailscale listener use the same file,
`~/Library/Application Support/QwenRunner/conversations/kepos.sqlite`.
The [legacy reader](../../kepos-core/src/store/native/../bootstrap/legacy.rs) reads the original project catalog
and UUID JSON files once. It supplies stable defaults for missing turn IDs,
branch IDs and creation dates. The schema, project catalog, chats, projections,
FTS index and version are committed together after comparing every reloaded
record against the normalized source and checking database integrity. A malformed
source or symlink aborts migration. Repair the source and retry.
Subsequent starts check the SQLite application ID and schema version.
The empty `kepos.sqlite.migrated` marker prevents accidental reimport if the
database disappears. Keep this marker with the database.

Legacy files remain unmodified and can contain messages deleted later.
They are a snapshot at migration time. Stop all Kepos processes and copy
the entire private directory for a current backup. Restore a known good database
while stopped. Keep the originals protected. Local storage is unencrypted.
Model folders and appearance preferences remain separate. Never share the
database to exchange a tree. Use the allowlisted JSON export instead.

### Schema and search

SQLite schema v1 stores metadata and navigation summaries in `chats` and
ordered entities in `turns`, `branches`, `notes` and `topics`. Each child row
keeps its own JSON payload, preserving optional fields such as ideas and
classification. Chat foreign keys cascade. Generated columns expose branch,
turn, message and project fields for SQL queries. The external-content FTS5
index `messages` follows turn inserts, edits and deletes inside the same transaction.
A single message can be read using `SELECT question,answer FROM turns WHERE chat=? AND id=?`.

The authenticated owner endpoint `POST /search` accepts `{"query":"сигн mod"}`.
Words are literal prefixes combined with AND. At most 100 ranked hits return
`id`, `branch`, `turn`, `side` and plain text `snippet`. Search covers all owner
questions and answers. Notes and extracted ideas are excluded. The guest and
static clients have no access to this endpoint. `/sessions` reads summaries without
message bodies or model discovery. `/catalog` handles discovery and `/list`
retains its legacy response.

The conversation limits remain 200 turns, 200 branches and 1,000 notes.
A local chat may exceed 4 MiB. Portable JSON is still capped at 4 MiB.
The model sees up to 12 recent pairs. The UI initially mounts 24 pairs and
60 history rows. The active path still travels over loopback.

## Reproducing the measurements

`make kepos-bench` seeds 120 synthetic conversations of 150 turns and one active
branch of 40 turns. It measures ten loopback requests each for `/sessions`,
`/read` and `/send` through SQLite with a simulated Ollama provider. No personal
profile or model is required.

In headless Chrome 159, the 200-turn sample took 75.5 ms to open on
`6610195` and 14.7 ms after the migration. The initial message area
went from 7,400 elements to 888. The comparison uses the same generated
answers, a warmed tab and seven timed iterations after three warmups.
It measures a history click through the server response and forced layout,
excluding model inference. Timings vary with the machine. Tests check data
and mounted counts instead of imposing machine-specific speed limits.
