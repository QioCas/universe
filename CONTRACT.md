# universe: contract between backend and frontend

Local, single-user web page. A 3D space: each project is a **star**, each AI session, note or swarm run is a **planet** near it. UI language: English. No build step, no CDN, no network calls except to its own server.

## Owners
| Files | Owner |
|---|---|
| `server/*.py`, `tests/*.py`, `universe` (launcher) | `api` |
| `web/scene.js`, `web/planets.js` (how planets look), `web/scene-demo.html` | `scene` |
| `web/index.html`, `web/style.css`, `web/app.js`, `web/panels.js`, `web/chat.js`, `web/stats.js`, `web/menu.js`, `web/loading.css` | `panels` |
| `CONTRACT.md`, `web/mock/*`, `web/vendor/*` | `boss` (read-only for everyone else) |

## HTTP
Python 3 standard library only. Binds `127.0.0.1:4321` only. Rejects a request whose `Host` is not `127.0.0.1:4321` or `localhost:4321` (403). Every non-GET request needs header `X-Universe: 1` and `Content-Type: application/json`, else 403. Errors are `{"error": "<message in English>"}` with a 4xx/5xx status. Static files come from `web/` (no path traversal). Times are ISO 8601 with offset, local time zone; dates are local days.

### GET /api/universe?range=7d|30d|all   (default 7d; the page always asks for `all`)
```
{ "generated_at", "range", "scanning"?: true,   // until the first scan has ended
  "systems": [ {"id":"MON-A","name":"MON-A"} ],
  "planets": [ Session | Swarm | Note ] }
```
Common planet fields: `id`, `kind` ("session"|"swarm"|"note"), `title`, `system` (system id, or null = no project, notes only), `started`, `last`, `moons` (array, may be empty).

- **Session** adds: `tool` ("claude"|"opencode"|"agy"), `cwd` (with `~`), `model` (or null), `turns` (0 for an agy session without token data), `tokens` {input, output, reasoning, cache_read, cache_write} or null when the log has none, `steps` (agy only, else null), `weight` (number or null), `share` (0..1, this session's weight / total weight of the SAME tool in this range, or null), `swarm` (`{"id","member"}` for a session that a swarm started, also when that swarm is no longer there; else null). `id` = `claude:<sessionId>` etc.
- **Swarm** adds: `board_path`, `level`, `posts_count`. Moon: `{"name","role","model","state","tool"}`, `tool` = "claude"|"opencode"|"agy", or null when the board does not say. `id` = `swarm:<first 12 hex of sha1 of the board path>`.
- **Note** adds: `color` ("gold"|"pink"|"cyan"|"lime"|"orange"|"violet"), `done` (bool), `body` (markdown), `rev` (first 12 hex of sha1 of the file content). Moon: `{"text","done"}`, one per `- [ ]` / `- [x]` line. `id` = `note:<file stem>`.

The first message of a member holds the command to post on its board, with the folder of the board and the name of the member; that is how the server knows `swarm`. Such a session has the `system` of its swarm as long as that swarm is in the answer.

A system exists if it has a visible planet. The range applies to sessions and swarms (by `last`); notes always show. Tiny sessions (opencode: output+reasoning < 500 tokens; agy: < 5 steps) never appear as planets; a Claude session appears from its first answer. Destroyed planets do not appear.

### GET /api/swarm/<id>
`{"title","level","started","board_path","members":[{"name","role","model","state","tool"}],"posts":[{"seq","at","from","to":[],"text"}],"live"}`

`live` = `{"seq","status","seen_by":[],"working":[]}` or null. `seq` = the last post of `user` (null if none) and `status` = what became of it: `seen` (everyone named has read it in Orca, or has written since), `delivered` (Orca holds it for them; `seen_by` = who has read it), `failed` (somebody was not reached), or null when it is not known. `working` = `boss` and members that Orca shows at work right now. Orca is asked only while a member is active, the last post is younger than 30 minutes, or a message has not been seen.

### GET /api/conversation/<session id>?before=n
`{"messages": [Message], "start", "total", "changed"}`: at most 200 messages, oldest first, ending at the newest one, or just before index `before`. `start` is the index of the first one returned; `start` > 0 means there are older ones (ask again with `before=start`). Message: `{"role":"user"|"assistant","at","text","truncated"?}` or, for tool calls between two texts, `{"role":"tools","at","tools":{"<name>":count}}`. `at` can be null. 404 when the log is gone or the session is unknown or excluded. Read from the log on every request, never stored. `changed` is a text that is different whenever the log has grown.

### GET /api/conversation/<session id>/live
`{"changed", "state"}`: cheap enough to ask every 2 seconds while a conversation is on the screen; when `changed` differs, read the messages again. `state` = `working`, `waiting` (it asks the user something in its Orca tab), `idle`, `closed`, or null when it cannot be known (Orca closed; an opencode session that was not opened from the page). 404 as above.

### GET /api/conversation/<session id>/commands
`{"commands": [{"name", "hint", "about"}]}`: the slash commands to suggest in the writing box, without the `/`; `hint` = the arguments (`<x>` must be given, `[x]` may be) or `""`. First the built-in commands of the tool (`BUILT_IN` in `server/commands.py`, only those that work from the page: none that open a menu, answer only in the terminal or leave the session), then the user's own, read from disk on each request (name, argument hint and description at the top of the file, nothing else):
- Claude: skills and commands in `~/.claude` and in `.claude` of the session's folder up to the root of its repository, installed plugins (`<plugin>:<name>`), skills synced from claude.ai (`anthropic-skills:<name>`); not those with `user-invocable: false`.
- opencode: commands in `~/.config/opencode` and in `.opencode` of the project.
- agy: skills in `~/.gemini/config`, `.agents` of the project and those that come with it; not those with `disable-slash-command: true`.

### POST /api/conversation/<session id>/message `{text}`
Types the message into the session, as if the user did it in Orca -> `{"opened"}`: the name of the workspace if a new tab was needed, else null. The session is looked up on every message, so that it is not opened twice:
- open in an Orca tab: typed there. Claude: `claude agents --json`, asked for every configuration folder in use, gives the process; agy: the process that holds `presence/<id>.lock`; opencode: the tab that the page opened;
- a Claude background session: a new tab joins it with `claude attach`;
- closed: a new tab resumes it, without taking the screen, and the message is typed when the agent is ready and shows this session. Until then the tab counts as the session's own, so trying again does not open another;
- open in an Orca tab that Orca has not loaded (after a restart of Orca, or in a workspace at rest): the tab is shown first, and typed into once Orca has it; 409 when that takes more than 5 seconds;
- open outside Orca: 409. That includes tmux, an editor or another terminal window started from an Orca tab: they inherit the name of that tab, so the terminal must have been started by Orca's own process (`orca-terminal…`). This needs `/proc` (Linux); without it an open session counts as outside Orca.

A tab that the page opens ends together with its agent (`exec`), so no shell can get the message there. In a tab of the user the agent is checked once more right before typing; if it ends within that fraction of a second, a shell can still get the text. 409 also for an empty text, more than 8000 characters, an agent that is asking for a permission (Orca refuses, so a message does not answer that), or when Orca did not confirm in time and the message may have arrived. 404 unknown session; 502 as for `/api/open`. The text is never part of a command line of the tab.

### POST /api/open `{id}`
Shows the session in the Orca desktop app -> `{"opened"}`: null when its tab was already there, else the workspace of the new tab that resumes it. The command always comes from the server, never from the request. 404 unknown session; 409 open outside Orca; 502 Orca missing, not running or without a workspace, the session's folder gone, or an id that is not valid.

### POST /api/fork `{id}`
Makes a copy of the session -> 201 `{"id","opened"}`: the id of the copy and the workspace of its new Orca tab, which opens behind the others. The session itself stays as it is, wherever it is open. Claude: `--resume <id> --fork-session --session-id <new id>`; opencode: its server makes the copy (`opencode api POST /api/session/<id>/fork`); agy: the new tab opens the conversation once more, and once it has loaded it, `/fork` is typed there (with `--prompt-interactive` it would be a message to the original). The copied messages count only once in tokens and statistics, for the original. Errors as for `/api/open`; 409 also for a session without messages.

### POST /api/new `{system, tool}`
Starts an empty session of `claude`, `opencode` or `agy` in the folder of a project -> 201 `{"id","opened"}` as above. The folder comes from the server: `~/repos/<system>`, also inside a group folder; `~/repos` for `repos`, the home folder for `Other`. 404 unknown project or tool; 502 as for `/api/open`, or when there is no such folder.

A session begun in one of these two ways is a planet at once, with `tokens`, `model`, `weight` and `share` null, for as long as the server runs, even if it is tiny. It can be read, written to and deleted like any other. Until its first message there may be no log: then `messages` is empty (for a copy: what the original holds), and deleting it closes its tab (`in_trash` null). agy gives a conversation its id with the first message; the page keeps the id `agy:new-…` it got, and the server translates.

### GET /api/stats
Counts EVERYTHING, including tiny and destroyed sessions (not the excluded ones, see Privacy).
```
{ "today",
  "week": { "claude"|"agy": {"percent","resets","seen","week_tokens"} },
  "days": [ {"date","units","tools":{ "<tool>": {"units","used","tokens":{...},"models":[{"model","units","used","tokens":<sum>}]} }} ],
  "unknown_models": [] }
```
`week`: `percent` = share of the weekly limit used, as read by Orca at `seen`; `resets` = end of that week (both null when the last known week is over); `week_tokens` = estimated tokens of a full week, or null. A tool that was never read is absent; opencode always is, because free models have no weekly limit. `used` = estimated fraction (0..1, may exceed 1) of one weekly limit, or null when unknown (see Weekly limit).

`days` holds only days with use, oldest first, and always the whole history: the page adds up the range it shows. `units` is the common unit below, so tools can be added together. A tool without use that day is absent.

### POST /api/swarm/<id>/message `{text, new_boss?}`
Adds a post from `user` to the board and wakes the agents it names -> 201 `{"seq","to":["<name>"],"failed":["<name>"],"opened","resumed"}`. `@name` is one member, `@all` everyone at work except the secretary; without a name it goes to `boss`. `failed` = on the board, but Orca could not wake them. `@fix` also names `fix-1`, `fix-2`; names inside code do not count. 404 unknown board; 409 empty text, text over 8000 characters, or a board whose files cannot be read or are not normal files.

A team without an active or starting member has finished. Then every message goes to `boss`. If the session that coordinates the board's Orca run is still open, it gets the message, also in a team at work. Otherwise a new Orca tab opens with the Claude session that led the board last (found in Claude's logs by what it did: it made the board or took over its run), as a copy (`--fork-session`) when it is open somewhere or may be. It takes over the run and answers on the same board. `opened` = the workspace of that tab, else null; `resumed` = whether it is the old session. The message is never part of the command line, but the path of the board is, and Claude reads it as an instruction: a path with anything but letters, digits and `_ . / + -` gets 409.

If no such session is found, the answer is 409 `{"error","confirm":"new_boss"}` and nothing is written. With `new_boss: true` a new session starts instead; it reads `record.md` and the posts, which in a cloned repo were written by someone else. 409, with nothing written, also when Orca does not answer and the message is for `boss`.

### Notes and destroying
- `POST /api/notes` `{title, body, color, system|null}` -> 201 + Note
- `PUT /api/notes/<stem>` any of `{title, body, color, system, done}` plus `rev` as last read -> Note. If `rev` is sent and the file has changed since, nothing is written: 409 `{"error", "note": <current Note>}`
- `POST /api/destroy` `{id}` -> `{"ok":true,"in_trash":true}`. The files move to the desktop trash (freedesktop.org Trash, `$XDG_DATA_HOME/Trash`), all of them or none:
  - note: its file; swarm run: the folder of its board;
  - Claude session: its log, the folder next to it (subagents, tool results), and its folders in `file-history` and `session-env`;
  - Antigravity: a copy of the conversation, then `agy conversations clean` deletes it, also from agy's list and search index; its `brain` folder moves too;
  - opencode: `opencode session export` as one JSON file per session (subagents included), checked against the number of messages, then `opencode session delete`.

  The statistics keep the tokens. `in_trash: false` = the log was gone already, so the item is only hidden. 409 when the session is open or cannot be checked, or when a member of the team still has its tab; 404 for an id this app does not know (excluded sessions too); 502 when the tool did not do it, and then nothing is deleted.
- `POST /api/restore` `{id}` -> `{"ok":true}`. Puts everything back (opencode: `opencode session import`), never over a file that is there now (409); 404 when the trash was emptied. For a note this works until the server stops; after that, restore it from the desktop trash. The last destroyed copy of a note comes back first, as `<stem>-2` if the name is taken again.
- Restoring in the file manager works too: the item shows again by itself. The JSON files of opencode go to `<data dir>/opencode/` and are imported by the next scan.
- `GET /api/trash` -> `{"items":[{"id","kind","title","destroyed_at","in_trash"}]}`: sessions and swarm runs that can come back. `in_trash: false` = only hidden: destroyed before 2026-12-24, when that was all it did, or without a log.

## Common unit (`units`)
Used wherever the three tools are compared. Per million tokens: input 1, output 5, reasoning 5, cache_read 0.1, cache_write 1.25, for every tool and model. It ignores price differences between models, and it is not money.

Tokens: `input` = new text the model reads; `cache_read` = text it read before and reads again from the cache; `cache_write` = text it stores in the cache; `output` = text it writes; `reasoning` = its thinking (Claude counts thinking inside `output`).

agy: tokens come from the per-conversation databases next to its summary database. Forked conversations repeat model calls; each call id counts once, for the oldest conversation.

## Weekly limit
Every scan asks Orca (`orca account list --json`) for the weekly percentage of Claude and agy and stores only tool, plan, window, percentage and time. One stored period = a stretch in which the percentage only rose; an early reset or another plan inside a window starts a new period, counted from its first reading. The estimate of a full week (`week_tokens`) is the summed tokens, all five kinds, of the last 4 periods of the current plan divided by the percentage they added; below 3% in total there is no estimate. `used` of a day = its tokens / `week_tokens`, so it always matches the two numbers next to it. This is a rough guide: the real limit does not count every kind of token the same. Use that is not in the logs of this computer makes the estimate too small.

## Weight
Used for a planet's `share` within its own tool. opencode and agy: the common unit. Claude: list price, because its models differ a lot in price, in USD per million tokens. Columns: `in` = input, `5m` and `1h` = cache write kept for 5 minutes or 1 hour, `read` = cache read, `out` = output. Source: https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-23.

| Model id starts with | in | 5m | 1h | read | out |
|---|---|---|---|---|---|
| claude-fable-5-2 | 8 | 10 | 16 | 0.20 | 40 |
| claude-fable-5-1 | 10 | 12.5 | 20 | 0.25 | 50 |
| claude-fable-5 (any other) | 10 | 12.5 | 20 | 1 | 50 |
| claude-opus-5-6, claude-opus-5-5 | 4 | 5 | 8 | 0.20 | 20 |
| claude-opus-5 (any other), claude-opus-4-5 to claude-opus-4-8 | 5 | 6.25 | 10 | 0.50 | 25 |
| claude-sonnet-5-6, claude-sonnet-5-5 | 2 | 2.5 | 4 | 0.10 | 10 |
| claude-sonnet-5 (any other) | 2 | 2.5 | 4 | 0.20 | 10 |
| claude-sonnet-4 (any) | 3 | 3.75 | 6 | 0.30 | 15 |
| claude-haiku-5-5, prompt <= 100k | 0.10 | 0.125 | 0.20 | 0.01 | 0.50 |
| claude-haiku-5-5, prompt > 100k | 0.50 | 0.625 | 1 | 0.05 | 2.50 |
| claude-haiku-4-5 | 1 | 1.25 | 2 | 0.10 | 5 |

Prompt = input + cache read + cache write of that one message. Unknown Claude model: use the sonnet-5-6 row and list it in `unknown_models`. Skip model `<synthetic>`.
The UI never shows weight as money. `share` only sets the size of a planet; the right column of Chats shows tokens.

## Projects (system)
From the session's folder: `~/repos/<X>/...` -> `<X>`; `~/repos/<G>/<X>/...` -> `<X>` when `<G>` is a group folder (`group_dirs` in the git-ignored `config.local.json`); `~/repos` or a group folder itself -> `repos`; anything else -> `Other`. `lab` is displayed as `Lab`. For a Claude session use the folder with the most messages.

## Privacy
Any session whose folder contains `/.orca/bots/counseling-bot` is dropped at reading time: never stored, shown or counted. Only metadata is stored (title, folder, model, times, token counts), never chat text; a conversation is read from its log only while someone views it, and once per start of the server to find the board and the member name in its first message (only these two are kept, in memory). Source logs are opened read-only and never changed.

## scene.js interface
```js
import { createScene } from './scene.js';
const scene = createScene(containerElement, { onSelect(planetOrStarOrNull), onHover(planetOrNull), onMenu(planet, event) });
// a star is { id, name, kind: 'system' }, the same id as in `systems`; onMenu: a right click on a planet, with its `contextmenu` event
scene.setData({ range, systems, planets });  // called again on refresh: keep camera, selection and positions; add and remove only what changed. Another `range` or many new planets rearrange everything; another set of projects does so only while nothing has been dragged
scene.focus(id);                      // smooth camera move to a planet or star, keeps the viewing direction; everything outside its project fades; null = overview
scene.back();                         // from a planet or star to the overview; false when already there
scene.select(id);                     // mark a planet and hold it still; null = none
scene.setInset(px);                   // so many pixels on the right are covered by a panel: the view glides to the middle of what is left; 0 = nothing covered
scene.rearrange();                    // glide everything into a tidy arrangement on several levels, a little different each time; show the overview
scene.explode(id);                    // Promise, resolves when the explosion ends and the planet is gone
scene.setPaused(bool);
scene.dispose();
```
Stars and planets float freely around their place and push each other apart. A drag moves a planet in the plane facing the camera, a star's planets trail after it, and letting go in motion throws. A click on a planet or star opens it (`onSelect` gets it, and the scene moves the camera there itself); a click on empty space or on something faded goes back (`onSelect(null)`; the page returns false from `onSelect` to refuse, e.g. for an unsaved note). A session with the `swarm` of a planet in the data does not float: it circles around that planet, drawn smaller, and trails after it like the planets of a star when it moves. The moons of the swarm stay, one for each member. The team stops circling while one of it is hovered or selected, or a member is held, but not while the swarm is dragged; a member that is dragged glides back when let go. A thin line joins a hovered or selected planet to its star, or to its swarm.

Import map (in every html file): `three` -> `/vendor/three.module.js`, `three/addons/` -> `/vendor/addons/`. Also available: `/vendor/marked.esm.js`, `/vendor/purify.es.js`, `/vendor/katex/` (loaded by `math.js` in the background, never waited for).

Formulas in chats and notes (`web/math.js`): LaTeX between `$…$`, `$$…$$`, `\(…\)`, `\[…\]` or in a `math`/`latex`/`tex` code block, and the plain-text formulas that agents write for a terminal in code (`D_{α,c} = (1 / V) · Σ_f ⟨f, f̄⟩`), which are translated to LaTeX first; the pointer over such a formula shows the original text. What is not surely a formula, or what KaTeX refuses, stays as written. The logs are not changed.

## Page
- Tabs: Home, Statistics, Chats. The logo leads to Home. Notes are hidden for now: `SHOW_NOTES` in `app.js` is false, which leaves out the tab, the notes in Home, and the button; their code and API stay.
- The page starts with the loading screen (in `index.html`, `loading.css`): the planet of the logo with three moons circling it, without any text, for as long as loading takes. It takes no clicks, lies under the top bar, so the tabs work meanwhile, and fades out as soon as the open tab has something to show (`leaveLoadingScreen` in `app.js`). It must never make anyone wait.
- There is no time range or length to choose: everything is shown.
- Home: a star opens a panel with the conversations of its project; one of them opens its planet. The sessions that a swarm started belong to it: their planets circle around the swarm instead of floating near the star, and the panel of the star lists them under it, indented. Without that swarm (deleted) they are not in Home. The panel of a planet (session or swarm) shows its conversation, with the writing box at the bottom, the same as in Chats; drafts are shared. While a panel is open on the right, the page tells the scene its width (`setInset`).
- Chats: the list on the left is grouped by project. The sessions that a swarm started stand under their swarm, indented, like files in a folder: a button on the row of the swarm, with their number, folds and unfolds them (here and in a star's panel; folded until one of them was open, and remembered); without that swarm, or with the filter Conversations, they stand there like any other. A chat opened from Home unfolds its project and scrolls into view. Both side columns can be dragged wider or narrower, and Ctrl+B hides or shows the left one (the list); both are remembered in `localStorage`. The right column of a session has its tokens and, at the bottom, Reveal in Orca, Compact and Delete. A right click on a conversation (in the list, in a star's panel, or on its planet) offers Focus, Reveal in Orca, Fork, Rename, Compact and Delete; a swarm has only Focus and Delete. Focus opens the chat alone, only its messages and the writing box, without the top bar, its title and both side columns; the small button at the top right or Escape ends it, and so does a reload or another tab. A right click on the name of a project in the list offers a new chat with each of the three tools. A new chat or a fork opens in Chats, ready to write.
- A `/` at the start of a message to a session opens a list of commands above the writing box, narrowed by what is typed. Arrow keys choose, Enter, Tab or a click puts the command in the box, Escape closes the list. Enter sends a command that is typed in full, unless its hint starts with `<`. Any other command can still be typed and is sent as it is. Swarm boards have no such list.
- Compact and Rename send `/compact` and `/rename <name>` through `POST /api/conversation/<id>/message`: Claude, opencode and agy all know both commands. So the tool itself changes the name, and the page reads it from the log like any title. A closed session is opened in a background tab for this. For 60 seconds after `/rename`, `GET /api/universe` reads the logs before it answers (it waits 5 seconds at most), so that the new name shows at once.
- Messages show the logo of the tool, in a swarm too (`tool` of the member; the boss is always Claude).
- The page says "Delete" for what the API calls destroy, and does it at once, without a question. The second click of a double click and a held key do nothing, because the next chat is under the button by then. There is no list of deleted items: right after a delete the message offers Undo, later the desktop trash brings things back.

## Mock mode
With `?mock=1` in the page URL the frontend reads `/mock/universe.json`, `/mock/stats.json`, `/mock/swarm.json`, `/mock/conversation.json` instead of `/api/...`, and keeps changes (notes, names, deletions) in memory. For mock mode serve with `python3 -m http.server 8099 --bind 127.0.0.1 --directory web`.
