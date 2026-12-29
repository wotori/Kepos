# QwenRunner and Agent Arena

QwenRunner is an optional local worker. The Python dashboard runs without Node,
a model or a browser. Opening the viewer does not launch a task. From the repo
root, attach to the default task with **Qwen.command** on macOS or use the CLI.

```sh
python3 dev_console.py --no-config --qwen
python3 dev_console.py --no-config --qwen /absolute/path/to/request.txt
```

For the standalone Rust GPU view open **Qwen-Plasma.command** or run
`cargo run --locked -p plasma-reactor -- --qwen`. It attaches directly to the
same local feed. [Plasma controls and status indicators](../../experiments/plasma-reactor/README.md#watch-qwenrunner).

## Run a job

Use Node.js 22+ and a compatible Qwen model served by llama.cpp at
`http://127.0.0.1:8080`. It must support `/health`, `/props`, `/tokenize`,
`/v1/models` and JSON-schema chat completions. Browser actions need Google Chrome
and an existing installation of playwright-core with WebSocket routing.
The worker tries Node resolution, then the optional local Codex runtime cache.
The task runner uses the existing browser tooling. Kepos has its own locked web build. The dialogs and double-click
launchers require an interactive macOS desktop.

**Run-Qwen.command** opens the dashboard and explicitly starts or resumes the
default task, `~/Desktop/task.txt`. A second launch does not take over a running
job. Start the server separately or set `QWEN_START_COMMAND` to an absolute path
to your trusted local launcher before using Start.command. The optional fallback
launcher is `~/Library/Application Support/QwenRunner/start.command`. The runner never
takes a launcher path from model output.

```sh
node tools/qwen-runner/run.mjs /absolute/path/to/request.txt
node tools/qwen-runner/run.mjs --offline /absolute/path/to/request.txt
node tools/qwen-runner/run.mjs --require-files /absolute/path/to/request.txt
node tools/qwen-runner/run.mjs --status /absolute/path/to/request.txt
node tools/qwen-runner/run.mjs --validate /absolute/path/to/request.txt
make kepos-test
```

Ctrl+C in the **runner** pauses it. Restart with the same file to resume from
the last checkpoint. Chrome starts with a fresh profile after a restart. A new
task text or `--new` archives the previous result and starts over. Offline mode
persists on resume. Use `--new` to switch back to web browsing. A public search
query and URLs can be observed by the sites, so use offline mode for inputs
which must not leave your computer.

Open **Downloads.command** in the runner directory to inspect the default
job’s download folder. The Download action records an attempt. The Files
counter advances after local storage and, for lists, model acceptance.
A temporary connection failure, DNS failure or timeout can trigger up to three
retries with increasing delays. They belong to the same step. The runner never
retries an access denial or a failed certificate check automatically.

## Conversations

For the public browser client, see [Kepos Web setup](../../README.md#kepos-web) and the [loopback API routes](web/README.md#public-site). The instructions below cover the local owner server.

**Kepos** runs on Rust. Source builds require Rust 1.88+, Cargo, a C compiler,
Node.js 22.12+ and npm. The [archive](../../README.md#portable-local-build)
includes the compiled host and browser assets.
The first launch prepares a locked React and TypeScript build. Later starts
reuse the local assets. See [web development and architecture](web/README.md)
for the test commands, storage contract and performance measurements.

Run `make kepos` or `make chat` from the
checkout, or double-click [Kepos.command](../../Kepos.command). From the Agent
tab in Plasma press **T** or click **Kepos**. You can also run
`./tools/qwen-runner/Start.command --talk` on macOS. The local browser UI streams
responses from llama.cpp on 127.0.0.1:8080 or installed models in Ollama on 127.0.0.1:11434.
The local owner uses `http://127.0.0.1:8788/` and stops after one hour
of inactivity. Repeating `make kepos` opens a tab through a private Unix socket.
If another program owns 8788, the launcher stops. The old `KEPOS_PORT` override is ignored.
The initial launch fragment grants access to your history. Never share it.
Kepos removes it before showing the chat. Browser bookmarks contain `chat` and
`branch` IDs. The chain icon beside a saved message adds `turn` and `side`.
Use **Открыть по ссылке** or paste the link into the running terminal and press
Enter to open an old port's bookmark. `make kepos KEPOS_LINK='…'` accepts the
same address at startup. Only the validated target is used. Another host never
receives the session key. The guest and static web clients have no saved links.
The local owner can explicitly attach a file using [the branch workspace](../../README.md#editing-a-file-in-a-local-chat).
The server reads the selected file at generation time and checks its content hash on an approved write.
Only the question and model answer enter history. Workspace files survive chat deletion.
No shell, arbitrary path or automatic execution is available to a model.
Completed turns and projects are stored in
`~/Library/Application Support/QwenRunner/conversations/kepos.sqlite`. Stop older
processes before the first run. The [one-time migration](web/README.md#data-and-limits)
retains legacy files as a private backup. A conversation holds up to
200 turns, 200 branches and 1,000 notes. Portable JSON is limited to 4 MiB. The active path supplies up
to 12 recent turns, subject to available context. Branches include their origin
turn. Select **Ветка**, type the first question and press Enter to create the
branch and send it together with the quote. Shift+Enter adds a line. The parent
draft stays in the current tab until you return. If generation is in progress,
Kepos waits for the source turn before sending the new question.

After a fork, select **Основная беседа** or a branch name above the input to
continue either path during a reply. Each branch has its own draft. If the model
is busy on another path, press Enter to queue one question for this branch.
**Снять с очереди** cancels that question without stopping the current reply.
Drafts and queued questions are local to the tab and disappear on reload.

New conversations and branches show an immediate topic label. After the first
answer, Kepos can ask the same resident model for a two- or three-word title
using excerpts of the question, quote and answer. This background request is
limited to 32 tokens, skipped during guest sharing and cancelled on a new
request. Manual names take precedence. Reopening history never runs inference.

Notes and replies are
private and shared wherever the annotated turn appears. Select text for either action.
Notes on a streaming answer
wait in the tab until the turn completes. If interrupted, copy the unsaved drafts
before switching conversations or reloading the tab.
Use **…** to rename or delete a branch or an entire conversation. Deleting the
root unlinks the file without a trash copy. This does not purge external backups,
other open tabs or inference caches. Stop an unfinished response before deleting.

Inside a fork, a sticky divider marks each change of branch along the quoted
path. Click its title to return to the start or its quote to highlight the source.
**Текущая** marks the destination of your next question. Dots on the question
map mark the first question of each fork. The main conversation stays plain.

After a reply finishes, open **Карта** to explore all paths in the conversation.
Select a question to see its path and answer preview. Double-click to open it,
or use **Создать ветку** to ask a follow-up from that point. Drag the canvas
to pan, pinch or scroll to zoom and use **Вся карта** to fit the tree.
Switch to **Дерево 3D → Линии** to see one continuous line per branch. Each circle
represents one question. A new line starts only at an explicit fork. A diamond
marks a branch with no saved questions. Older conversations without branch
metadata stay on one line, even across topic changes. Drag to rotate,
use Shift-drag to pan, pinch or scroll to zoom. The play button repeats growth
from the root. Select a circle to preview the answer or double-click to open it.
The map is available in local and personal remote owner sessions.

Choose **Крона** in the upper left to see the original spreading tree. Questions
appear at the ends of short shoots or at fork junctions. Notes and extracted
ideas remain in the reading pane. Switch back to **Линии** for separate idea
leaves. Comparing layouts preserves selection, rotation and zoom. The choice
lasts until the tab reloads and requires no inference or changes to saved data.

### Private insights

Use the star at the end of the **Мысль** palette to mark a passage without writing
a comment. You can also star a note or its reply while writing or from **Заметки**.
The notebook shows the date and time of the mark. Removing the star preserves
the original color and comment. The trash icon deletes the note and its nested
replies after confirmation. It leaves the conversation and other notes intact.

Click a gold dot on the question rail to jump to its quote. Click again for the
next insight in that exchange. A gold star marks the original turn in the map
and both tree layouts, even when a later fork inherits the quote. Use
**★ С инсайтами** with the history and garden filters. A gold point orbits each
marked tree when wind is enabled. Disable **Ветер** to keep it still.

Stars and timestamps are private note metadata. Prompts and shared tree documents
omit them. The desktop app persists them in SQLite. In Kepos Web, opt into
browser history for persistence across reloads.

### Exploring ideas

The path above the input and sidebar place a new fork under the branch open
when you select an inherited message. The map follows the original turn.
Deleting a branch removes its nested entries as shown in the sidebar. Older
files keep their original nesting.

Select text and click **Мысль** to save the quote as a private note.
Top-level notes appear as solid leaves. Hover along a branch to skim replies,
click a leaf to pin an idea, or use Shift + Left/Right at the selected turn.
**К источнику** opens the source message with a highlight when possible.
**Углубиться** starts a branch using the source quotation. The note body stays
private. Zoom in for labels or select a question on dense trees.

In the map, **Извлечь тезисы** processes one answer, a branch's own answers,
or all answers. Click **Начать** to run the selected model. It receives only
the first 8,000 characters of one saved answer at a time, plus instructions.
Up to three ideas with matching quotations are kept per answer. A matching
quote verifies text, not the interpretation. Empty results are cached too.
Stop or close the map to cancel. Completed answers are skipped on the next run.
Desktop auto mode is off by default. Opt in for new replies in this tab only.
It requires the same resident model, yields to foreground work and skips busy
periods. Extraction is disabled during guest sharing. Static Kepos Web only
runs manual extraction and loses its in-memory results on reload.

Hover the question rail on the right to preview and click to jump. A waiting
indicator gives way to a live cursor when the first text arrives. The chat
follows new lines while you are at the bottom. Scroll up or select text to
read a passage, then return to the bottom to resume following the reply. Use the swatches or the **Тема** menu below the history
tree to switch between OLED, classic green, graphite and light. The selection
persists across launches and applies to the graphs and diagram backgrounds.
Kepos renders Markdown during streaming, including headings, bold text, code,
tables and plain measurements. Formulas and diagrams wait for closing delimiters.
The database retains the original source. Fenced Mermaid diagrams use
a sandboxed frame, strict mode and an existing local runtime from a global npm
installation or the VS Code Mermaid extension bundle. Source remains available
when rendering fails. Ordinary chat prompts contain no graph or diagram examples.

In the **Задание** or **Проект** form, choose a model before creating a draft.
The runner checks Ollama's installed list and model metadata, skips cloud entries
and uses the local chat endpoint. Agent tasks need structured output support and
may browse public websites. Model quality affects planning and verification. Use
`--ollama=gemma3:4b` with a locally installed model to select it on the command line.
Choosing an unavailable Ollama model does not fall back to llama.cpp.

### Personal remote access

Run `make kepos-remote` on the Mac with Tailscale connected and MagicDNS
enabled. Both devices need the same untagged Tailscale owner, with access to
TCP port 8787 allowed by the tailnet policy. Use the exact URL and 12 digits
printed in the terminal. The code is valid until shutdown. Treat it as a
private credential. Five incorrect entries trigger a one-minute cooldown.
Lock the tab before walking away. Stop the server with Ctrl+C to invalidate
all sessions. Keep the Mac powered with the lid open. The foreground launcher
uses `caffeinate -i` to inhibit idle sleep and omits the local idle timeout.
No login item or permanent serving rule is installed.

[Serve](https://tailscale.com/docs/features/tailscale-serve) forwards the
tailnet address to a random loopback port. The handler checks the proxy's
owner login and forwarded host and scheme, then checks the browser origin
and session credential on API requests. It rejects Funnel traffic and
remote guest management. The owner's history and model controls are shared.
The port uses HTTPS when the device has a certificate domain, otherwise
HTTP inside Tailscale. Issuing a certificate records the device DNS name in
[certificate transparency logs](https://tailscale.com/docs/how-to/set-up-https-certificates).
Use `tailscale status` and `tailscale serve status` for diagnostics.
The automated suite simulates Serve headers and checks the browser flow with
a temporary store. Test the exact URL from another device before leaving home.

### Personal access through Cloudflare

For a two-hour trial without a domain, run `make kepos-quick KEPOS_EMAIL=owner@example.com`
with your own address. The protected connector handles the email PIN. Use
the terminal code to pair the [Android Quick client](../../mobile/README.md)
or a browser. Cloudflare terminates HTTPS. Recheck the URL after each restart.

[Setup and troubleshooting](CLOUDFLARE.md) cover a separate hostname,
a locally managed tunnel and the Access application. Run
`make kepos-public-check` to check files, the sign-in redirect and team keys.
`make kepos-public` runs the connector in the foreground. Each request must
have a signed Access application token for the configured team, audience
and owner email. The terminal pairing code is also required. HTTPS ends at
Cloudflare. The Mac still runs the models and stores the history.

### Guest access

In Kepos, open **Гостевой доступ**, choose a local model and create a 30-minute
invitation. `make guest` opens the picker. `make guest MODEL=ollama:gemma4:26b`
or `make guest MODEL=llama` explicitly starts an invitation for that model
on first launch. If the owner is already running, confirm the model in the picker.
The owner stays on loopback. A separate HTTP listener binds to a private IPv4
address on a physical LAN interface and checks the peer subnet. The Rust host
uses `ifconfig` on macOS and `ip` on Linux. Use a trusted network.
HTTP traffic including the messages is unencrypted.

Share only the link or macOS QR code from the invitation panel. The first person
who taps **Начать беседу** exchanges the fragment for a guest session tied to
that IP and browser tab. Subsequent use of the invitation fails. The guest
server keeps up to 12 turns in memory. It has no routes for owner history,
notes, settings, files, agent tools or model management. Ollama can load
the selected local model on the first guest question if no other model is
resident. An existing llama.cpp server must still be running with the same model.
Plot and Mermaid blocks appear as source in this view.

In the same owner session, use **Отключить гостевой доступ** to revoke access
and stop any active guest generation. Closing the invitation dialog keeps
the listener open. Access ends automatically after 30 minutes or when
the server exits. Revocation leaves already displayed messages on the guest
device and leaves the model loaded.

### Reply length

The selector beside Send applies to owner, guest and standalone chats until the tab reloads.
**Авто** keeps the usual provider settings. **Кратко** requests 1–3 sentences (up to 256 tokens),
**Средне** requests 2–4 paragraphs (1,024 tokens) and **Подробно** asks for an explanation with
examples where useful (4,096 tokens). These are upper bounds. Available context and guest
limits can reduce them, and a model may stop mid-sentence. Each queued question keeps its
original choice. The setting stays out of saved turns, tree exports, titles and idea requests.

### Local model folders and math

Use **Настройки** in conversation to list GGUF directories. One absolute path per line,
up to 16 directories. Home-relative paths with `~/` are accepted. The scan is bounded
to five levels, 6,000 entries and 150 models. It skips symlink entries, named adapters,
auxiliary files and noninitial split shards. Folder preferences are stored in
`conversations/folders.json`. Ollama supplies its own installed list through the local API.
Loading a GGUF uses an existing Homebrew llama-server, offline on port 8080. Use a model's own
launcher when it needs a special build or adapter.

**Память** and `make memory` show Ollama's `/api/ps` estimates and macOS
llama-server RSS separately from weight size. RSS can exclude GPU allocations.
The chat guards against a second model load by default, with an opt-in per tab.
This check applies to the conversation UI, independently of agents and other apps.
Use `make unload MODEL=llama` or `make unload MODEL=ollama:gemma4:26b` with the
exact identifier shown by `make memory`. `make unload-all` attempts all listed
targets. These commands act immediately, without deleting weights. Ollama uses
`keep_alive: 0`. Check for other clients first. For llama.cpp, only an idle,
verified current-user loopback listener on 8080 is eligible for SIGTERM, including
a separately launched Homebrew server or the bundled Qwen server under
`~/Documents/models`. Additional processes are read-only. Missing metrics are
reported separately from an empty model list.

Use **Построить график** on a reply containing a fenced `plot` block, or run
`make math` to open the standalone math panel. It includes numerical tangent
and integral estimates, a parameterized planar
vector field and a geometric illustration of the SU(2) nonlinear term for unit vectors
([field strength, equation 29](https://edu.itp.phys.ethz.ch/fs09/pert/QCD_Lagrangian1.pdf#page=28)).
No field equation is solved. The plot grammar accepts numbers, x, pi, e, parentheses,
explicit arithmetic (+, -, *, /, ^), sin, cos, tan, ln, log, abs, exp and sqrt.
Numerical estimates assume smooth functions. A model may offer a single expression
in a fenced plot block. The parser never evaluates arbitrary code.
LaTeX is rendered as MathML if a local KaTeX browser build is present in the
supported local application bundle or global npm prefix (/opt/homebrew or /usr/local).
After the initial UI build, the plots work offline without a running model.

## Projects

In Plasma on macOS, select **Проект** or press **P**. Write a task, use **Куда сохранить…**
to choose a new .html, .js, .json, .md or .txt file and press **Старт**. For a game or interactive
page, choose HTML. The runner uses local inference only. The destination comes from the
native picker and stays separate from the prompt. Include no private paths in your description.
The worker checks document structure and classic JavaScript or JSON syntax where applicable,
retries invalid generations up to twice and verifies saved bytes. It never evaluates generated scripts.
A pause interrupts generation. Continuing restarts the interrupted generation.
The destination must support hard links for exclusive publication. Existing files are never replaced.

**Итог** shows a receipt or an error. Only **Открыть** launches the HTML. Review generated
code before using it. Syntax checks and a restrictive resource policy cannot establish safety
or correct behavior. The **Файлы** button reveals the output in Finder. Both buttons check
the recorded digest first. Use `node tools/qwen-runner/run.mjs --project --validate /absolute/path/to/project.txt`
to check a saved project from its private request file.

## Download lists

In Plasma press **N**. Use **⌘V** or **Вставить** to paste the task. **Из XLSX…**
appears beside the other dialog buttons and is enabled with an empty task field.
It reads static cell hyperlinks from local XLSX worksheets, skips unsupported
links and removes repeats. Formulas, URLs written as plain text and instructions
in cells are ignored. The import has limits of 16 MiB compressed and 32 MiB of
worksheet/relationship XML. It uses neither Excel nor a cloud service.

Open **Задача** and review the draft before starting. A draft can now include
links from unfamiliar sites, including unrelated links in notes. Remove any
rows you do not want. You can also paste the following format into a chat.

```text
@download-list
https://www.rfc-editor.org/info/rfc1149
https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf
```

Supply 1–128 unique public HTTPS addresses, at most 512 characters each.
Each row requests one distinct file you are authorized to download. Use an
ordinary prompt for a specific edition, multiple files from one page or a
different task. Ordinary file tasks also have button and wait actions.

Qwen receives the current page, tool results, available actions and recent
errors. It selects one action per step, including opening a page, following a
link, clicking a visible download or navigation button outside a form, waiting
3 or 10 seconds, trying a different link, downloading or deferring. Direct
button navigation is held for inspection. Only observed links or the original
row can be selected. No arbitrary JavaScript, selectors or form data come from
the model. A successful sequence of action names on the same origin can inform
later choices within this job. Each new page supplies fresh targets.

One browser processes the list sequentially. Each row gets up to 20 steps,
including at most six waits, plus review of a final pending file. This uses
more model calls than the old parallel queue. Resume opens a fresh browser,
retains intact accepted files and rechecks pending evidence. Access denial,
TLS failure or a blocked operation ends that row. Deferred rows and duplicate
bytes cannot count toward success. The private checkpoint keeps the last 256
decisions. The public activity feed omits URLs, page text and review notes.

Qwen checks the observed route, label, type, size and hash, with a short
preview for plain text, CSV and JSON. The runner checks the file on disk
before counting it and rechecks the manifest at completion. A rejected file
may remain in the private downloads folder and counts toward the size limit.
Use the verification receipt to identify accepted files. This checks download
evidence and cannot guarantee semantic correctness or safety of the content.

Most sites use public GET requests. A list row or an explicit URL in a
`--require-files` task can also offer a visible **Download … .zip** or
**Скачать … .zip** button. The model may wait for an inactive button or
expand the other links. In a single-file task, open the requested page
first to discover these buttons.

The worker rechecks visibility, the label, the numeric archive ID and the
destination. A dedicated HTTPS client submits only the site's fixed public
archive form. The destination must be on the page's origin at `/download`
or one of its supported download endpoints. Only a numeric hidden ID,
the submit label and an optional opaque hidden field are supported.
No cookies, user-entered fields, model text or account credentials are
sent. One 302/303 redirect may supply a temporary token on the same
endpoint. Neither the form body nor that URL is saved in the checkpoint.
The browser still blocks arbitrary POSTs. The sealed ZIP must have a
declared size and a valid archive envelope. The limit is 1 GiB per file,
24 GiB across the job, with a 15-minute timeout. Incomplete one-shot
transfers do not resume at a byte offset. If the connection breaks after
bytes arrive, the list agent may reopen the original page once and inspect
the new buttons before deciding whether to start again. The runner never
replays the previous submission. Reopening a list retries
unresolved rows with a fresh page.

A few existing attachment tools for
ROMsGames, Apotris GBA, Goodboy Galaxy's free demo and the Celeste PICO-8 cart
remain limited to exact supported task URLs. Qwen can choose these tools when
available. They handle site-specific requests and timers internally.

For timed attachments only a matching Save Game request is allowed. For the
free demo, two narrowly scoped same-site download requests are allowed.
Temporary attachment links stay out of the saved file manifest. Supported PlayStation disc pages can stream
a ZIP, 7z or single-volume RAR 4 archive up to 1 GiB per file with a 24 GiB aggregate check.
A partial transfer can resume if the server returns the requested range.
For one large interrupted download, Qwen can select a single stream or
ordered ranges. The latter needs a strong ETag, limits concurrency to three
requests and checks each range against the same ETag and expected length.
Only contiguous bytes are written. The disc transfer budget is one hour per
attempt group. A stalled connection still times out after 45 seconds.
The worker checks the archive envelope and computes SHA-256. It never
extracts or launches the contents. A hash detects subsequent local changes
and does not establish the publisher or contents of an archive.

## Send a suggestion

Use **Идея** (H) in the macOS Rust sidebar for the selected job, or **H** in
Agent Arena for its attached job. **Qwen-Hint.command** targets the default
task. For a custom path, run `./tools/qwen-runner/Hint.command /absolute/path/to/request.txt`.
The private queue accepts up to 16 short suggestions of 600 characters each.
You can send ideas while paused and resume later. New runs get separate inboxes.

The worker considers suggestions in order between steps, after initial planning
and any pending safety check. Acknowledgement follows a model decision.
Accepted suggestions update the working approach and trigger fresh verification.
They cannot grant permissions, count as evidence or replace the original
requirements. The private inbox file is removed after the decision is saved.
The local checkpoint may retain the resulting plan. Avoid sensitive details,
since public search terms and page requests can reach websites.

## Read the display

The Arena panel reads the latest status and a bounded journal tail twice per
second. The top tracks activity and the last step. The left column shows actual
counts and the distribution of recent actions. The reactor responds to the age
of the latest update. The tape shows the newest actions first. P, W, R, S, D, C
mean plan, web, read, save, draft and check. An exclamation mark indicates a
technical error. Checked parts count reviewed chunks of the request, not a
percentage of work completed.

- **Enter** shows or hides the automation browser. This is disabled in Stream
  View and Replay. The requested show/hide flag does not establish that Chrome
  has an open tab. Manual challenges take precedence.
- **O** selects a pane, **Z** toggles zoom, **F3** switches to terminals.
  **3** returns to Arena from another screen. **Q** closes the viewer after
  confirmation. The runner keeps its own lifetime.
- **LIVE** needs a running process and a fresh status. **STALE** means no update
  for three minutes. **OFFLINE** indicates a missing worker and **LAST RUN** a
  terminal status. Missing metrics show `--`.
- To forward pulses only from Arena to an HTTP event window, run
  `cargo run --locked -p plasma-reactor -- --listen 8765` separately and start
  the viewer with `--qwen --qwen-plasma 8765`. The viewer sends the latest new
  step per poll to the IPv4 loopback listener. Each message contains a hashed
  event ID, a fixed action label, a type and a live badge. No historical backfill,
  prompt text, URLs, paths, or credentials are sent. Delivery is best effort.

## Local records and limits

The task path selects a private directory under
`~/Library/Application Support/QwenRunner/` by the first 20 hex digits of the
SHA-256 of its absolute UTF-8 path. The Arena feed reads only `status.json`,
`progress.jsonl`, `running.pid` and `view.mode`. The technical journal can reveal
timing, counts and categories of work. Stream View hides the dashboard details
but does not close other windows or stop a separately enabled Plasma bridge.
Qwen activity is not part of recorded Arena transcripts or replay.

The worker stores private drafts, source excerpts, model notes and progress in
`checkpoint.json`. Local records are not encrypted. Do not commit them.
**Result.command** opens the result or partial answer. **Verification.command**
opens the model's own report. A completed run needs both a check against each
part of the request and a final model confirmation. A match against a captured
quotation or file hash does not independently establish factual accuracy.

**Downloads.command** opens the separate downloads directory. If downloads are
mandatory, use `--require-files`. The runner allows supported public document
and media formats and unopened ZIP archives from direct HTTPS links, up to 64 MiB per file and 512 MiB
per run. It does not run files, reuse personal cookies, overwrite existing files,
or automate solving CAPTCHAs. File signatures and checksums do not establish
that downloaded data is safe. POST is limited to supported manual verification and the specific
download controls described above. Sites may still cause side effects on GET. No shell,
disk management, credentials, payments or arbitrary filesystem tools are given
to the model. Use only on tasks and sites you are authorized to access.
