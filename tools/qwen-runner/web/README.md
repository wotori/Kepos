# Kepos web application

Kepos has three React and TypeScript entries. The static site runs independently of the owner and guest servers.
The existing Node HTTP listeners own the local model and filesystem APIs.
They serve the built pages directly. There is no additional web service,
server-side rendering, client-side router or CDN.

## Public site

`make kepos-web` serves only `dist/site` at http://127.0.0.1:4173/. The public [GitHub Pages site](https://wotori.github.io/vibe-reactor-console/) uses that directory as the root of the separate `gh-pages` branch. A push to main alone does not redeploy it. Only the static HTML, hashed assets, icon and .nojekyll belong on that branch.

The [browser adapter](src/site/client.ts) shares [conversation operations](../kepos/conversations.mjs) with the local server. A per-tab in-memory map replaces the filesystem. The [transport](src/site/local.ts) restricts requests to 127.0.0.1, omits cookies and refuses redirects. No local model requests occur before connection. The API server must allow the exact page origin. Trust all projects on that origin before granting access. Browser local network rules may also require a permission prompt. Use a local server you trust, since a proxy can forward prompts elsewhere. The desktop-only KaTeX and Mermaid runtimes are absent from this bundle.

| Server | Default loopback port | Model discovery | Streaming reply |
| --- | ---: | --- | --- |
| Ollama | 11434 | `GET /api/tags` | `POST /api/chat` (NDJSON) |
| LM Studio | 1234 | `GET /v1/models` | `POST /v1/chat/completions` (SSE) |
| llama.cpp | 8080 | `GET /v1/models` | `POST /v1/chat/completions` (SSE) |

The public client accepts ports 1024–65535. Only the two Chat Completions adapters accept a local bearer key. The first request lists models. Sending a question includes the system prompt and up to 12 earlier exchanges on the selected path. Switching backends preserves that context until the visitor starts a fresh conversation. See [setup](../../../README.md#kepos-web).

## Owner bookmarks

[links.mjs](../kepos/links.mjs) accepts `/?chat=<id>&branch=<branch>&turn=<id>&side=answer`. The branch defaults to `root` and the message is optional. [Bookmarks.tsx](src/owner/Bookmarks.tsx) synchronizes browser history on chat changes and uses the normal authenticated read operation. The feed mounts the target page before scrolling. A link to an inherited turn keeps the viewing branch. A missing message falls back to that branch with a notice. The initial launch fragment is removed separately, and the remote client ignores URL credentials. Bookmarks do not survive deletion or an export/import cycle that replaces IDs.

## Tree exchange

[TreeTransfer](src/owner/TreeTransfer.tsx) uses the same two operations in both clients. The desktop listener requires the owner session and origin for `POST /tree/export` with `{"id":"…"}` for v1 or `{"id":"…","view":{"layout":"lines","structure":"topics"}}` for v2 and `POST /tree/import` with the document as its body. The optional view requests cited ideas and existing topics. Without a saved grouping the export uses `original`. Only import accepts a larger body. It validates before saving and returns the new root target. The guest listener exposes neither operation. The static adapter handles both operations inside the tab. Download the file before reloading.

The [adapter](../kepos/tree-transfer.mjs) remaps IDs and selects allowed fields. The portable [tree module](../tree/README.md) owns the versioned format, ancestry, model context, topology and geometry. Use `make kepos-tree` to build a local ESM tarball with declarations. Only trusted modules registered in [visualizers.ts](../tree/visualizers.ts) run in the app. They receive topology and idea counts. The React view joins geometry to private reader data by node ID.

## Development loop

From the repository root on macOS with Node.js 22.12+ and npm, run
`make kepos`. Keep the terminal open. Stop with Ctrl+C and rerun after
editing. A new process serves a consistent set of assets. An already open
tab continues to use its original server. Save unfinished drafts before closing it.

| Command from the repository root | What it checks |
| --- | --- |
| `make kepos-build` | Prepare locked dependencies, type-check the app and tests, build three pages and the diagram frame |
| `make kepos-test` | Build and run TypeScript, HTTP, storage, runner and isolation tests |
| `make kepos-browser` | Build and run Playwright in installed Google Chrome, headless |
| `make kepos-bench` | Compare new and reused indexes after an edit from a second store |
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
| Text brightness per dark palette and browser origin | [TextBrightness.tsx](src/owner/TextBrightness.tsx), [style.css](src/style.css) |
| Owner composition, theme, dialogs and model selection | [owner/main.tsx](src/owner/main.tsx), [useModels.ts](src/owner/useModels.ts) |
| Thread navigation, drafts, note queue and interrupted requests | [state/threads.ts](src/state/threads.ts) |
| Conversation map, branch layout and viewport | [graph.ts](src/state/graph.ts), [ConversationMap.tsx](src/owner/ConversationMap.tsx), [MapCanvas.tsx](src/owner/MapCanvas.tsx) |
| 3D tree, camera and projected SVG curves | [growth.ts](../tree/growth.ts), [crown.ts](../tree/crown.ts), [TreeCanvas.tsx](src/owner/TreeCanvas.tsx), [treeCamera.ts](src/owner/treeCamera.ts), [treeView.ts](src/owner/treeView.ts) |
| Question rail, selective rendering and range restoration | [Feed.tsx](src/owner/Feed.tsx), [selection.tsx](src/owner/selection.tsx) |
| Typed owner operations and stream decoding | [api/owner.ts](src/api/owner.ts), [api/transport.ts](src/api/transport.ts) |
| Guest UI and invitation exchange | [guest/main.tsx](src/guest/main.tsx), [guest/client.ts](src/guest/client.ts) |
| Tables, inline notation and incremental parsing | [markdown](src/markdown) |
| Expression grammar, canvas drawing and controls | [math](src/math) |
| Owner HTTP, guest HTTP and shared wire formats | [talk.mjs](../talk.mjs), [guest.mjs](../guest.mjs), [http.mjs](../kepos/http.mjs) |
| Foreground jobs, invitations and cancellable title generation | [runtime.mjs](../kepos/runtime.mjs) |
| Paths, private annotations, prompt construction and files | [history.mjs](../history.mjs), [prompt.mjs](../kepos/prompt.mjs), [storage.mjs](../kepos/storage.mjs) |

Add owner operations to the typed owner API and the authenticated owner
handler. Guest routes have a separate allowlist and credential. A guest
listener only serves the guest build and logo. Its one-time invitation is
exchanged for a tab credential on explicit join. The original link, owner
session and local file paths must stay out of prompts, client bundles and logs.
Guest traffic is plain HTTP for trusted LANs only.

The server emits one JSON object per line. Each `text` event is a delta.
A final `id` with `turn` confirms owner persistence. A guest receipt only
has `id`. A request that ends without a receipt remains unsaved. Use one
foreground operation per server. Within a conversation, the tab queues at most
one question per path. Each job owns its target, model options and stream even
when the reader switches branches. Returning to a path restores its local draft
and pending reply, and reads completed turns from storage. An annotation on a pending answer waits for
its permanent turn ID. Creating a branch reuses the normal send path, including
the model memory guard. A rejected question stays in the input for retry.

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
operation and static tab client share [ideas.mjs](../kepos/ideas.mjs).
They read one answer, validate exact quotes and re-read the conversation
before saving `turn.ideas`. An empty array means processed. No generated
summaries or note bodies enter chat prompts. The tree attaches separate
leaf geometry to existing edges without changing question or fork counts.

## Reflection

[Reflection](../kepos/reflection.mjs) sends bounded, numbered questions to the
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

[Project folders](src/owner/Projects.tsx) group complete conversations. The
[shared catalog](../kepos/projects.mjs) uses the owner-only `POST /projects`
route or an in-memory implementation for the standalone tab. The operations
are `create` (name), `rename` (id, name), `move` (chat, id, with an empty id
to unfile), and `remove` (id). The first send in a new conversation may
supply a project ID. The saved conversation keeps that ID across all forks.
`/sessions` returns the project list and conversation summaries together.

The owner stores an atomically replaced JSON catalog called `projects`
alongside conversation files. Names never become paths. Deleting a folder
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
messages, graphs or notes. The optional sidebar folder never changes a fork position.
Only nearby rows draw SVGs at normal zoom. **Весь сад** fits the whole collection.

Selecting a tree opens a [read-only preview](src/owner/GardenPreview.tsx).
Only the selected path is requested via `/read`. The preview uses its own state,
renders up to eight saved exchanges at a time, and displays the source quote
instead of repeating inherited messages. It does not render private notes,
activate interactive diagrams, start inference or navigate the main thread.
The standalone client reads its in-memory store through the same interface.

[3D garden](src/owner/GardenScene.tsx) reuses the tree orbit camera. Its
[layout](src/owner/gardenSpace.ts) groups summaries by browser-local day, newest
nearest the camera. `createdAt` is the time of the first question or import in
Unix milliseconds. For legacy chats the owner uses file mtime and sets
`estimatedDate` in memory. The next ordinary save preserves that estimate.
Neither field is exported.

## Removing a fork

The branch bar, garden, original map and sidebar use a shared confirmation.
[Subtree membership](../kepos/subtree.mjs) follows the history folder when
present, otherwise the message parent. The client sends the affected branch IDs
and question count in `cut` with the existing confirmed `/delete` request.
The shared store checks both against the current conversation before saving
and rejects a cut targeting the root. Changes to note content or titles alone
do not invalidate the count. Removing a fork clears topics derived from removed
sources. Other topics retain surviving members while the chat has at least
two questions, the minimum for reflection and portable topic groups.
The main conversation can still be removed separately from its history menu.

## Data and limits

The existing per-conversation JSON stays in
`~/Library/Application Support/QwenRunner/conversations`. Legacy turns
without IDs or branch fields get stable defaults when read. Opening a file
does not rewrite it. The summary cache is in memory and contains no message
bodies or notes. `/sessions` reads summaries without discovering models.
`/catalog` discovers models separately. `/list` retains the combined response
for older clients. A refresh checks directory metadata, including replaced
and removed files. The active conversation is read again when selected.
Successful writes replace one file atomically. Completing an answer rechecks
the current path. Two separate processes can still race simultaneous edits
to the same file. There is no shared transaction manager.

The existing caps are 200 turns, 200 branches and 1,000 notes per file,
with a 4 MiB file limit. Model context uses at most 12 recent pairs.
The UI initially mounts 24 pairs and 60 chat rows. The question map includes
the whole path. Buttons extend the visible range, and jumps can open another
window directly. Search matches titles, including branch titles. The complete
selected path still travels over loopback. For larger limits, measure transfer,
JSON parsing and layout separately before introducing storage pagination.

## Reproducing the measurements

On the development Mac, 500 synthetic files of 20 turns each took a median
88.56 ms to index from scratch and 2.63 ms to refresh after one edit.
The test compares the resulting summaries on each iteration.

In headless Chrome 159, the 200-turn sample took 75.5 ms to open on
`6610195` and 14.7 ms after the migration. The initial message area
went from 7,400 elements to 888. The comparison uses the same generated
answers, a warmed tab and seven timed iterations after three warmups.
It measures a history click through the server response and forced layout,
excluding model inference. Timings vary with the machine. Tests check data
and mounted counts instead of imposing machine-specific speed limits.
