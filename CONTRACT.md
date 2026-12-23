# universe: contract between backend and frontend

Local, single-user web page. A 3D space: each project is a **star**, each AI session, note or swarm run is a **planet** around it. UI language: Vietnamese. No build step, no CDN, no network calls except to its own server.

## Owners
| Files | Owner |
|---|---|
| `server/*.py`, `tests/*.py`, `universe` (launcher) | `api` |
| `web/scene.js`, `web/scene-demo.html` | `scene` |
| `web/index.html`, `web/style.css`, `web/app.js`, `web/panels.js`, `web/stats.js` | `panels` |
| `CONTRACT.md`, `web/mock/*`, `web/vendor/*` | `boss` (read-only for everyone else) |

## HTTP
Python 3 standard library only. Binds `127.0.0.1:4321` only. Rejects a request whose `Host` is not `127.0.0.1:4321` or `localhost:4321` (403). Every non-GET request needs header `X-Universe: 1` and `Content-Type: application/json`, else 403. Errors are `{"error": "<message in Vietnamese>"}` with a 4xx/5xx status. Static files come from `web/` (no path traversal). Times are ISO 8601 with offset, local time zone; dates are local days.

### GET /api/universe?range=7d|30d|all   (default 7d)
```
{ "generated_at", "range",
  "systems": [ {"id":"MON-A","name":"MON-A"} ],
  "planets": [ Session | Swarm | Note ] }
```
Common planet fields: `id`, `kind` ("session"|"swarm"|"note"), `title`, `system` (system id, or null = free idea zone, notes only), `started`, `last`, `moons` (array, may be empty).

- **Session** adds: `tool` ("claude"|"opencode"|"agy"), `cwd` (with `~`), `model`, `turns`, `tokens` {input, output, reasoning, cache_read, cache_write} or null for agy, `steps` (agy only, else null), `weight` (number, null for agy), `share` (0..1, this session's weight / total weight of the SAME tool in this range; null for agy), `resume` (shell command). `id` = `claude:<sessionId>` etc.
- **Swarm** adds: `board_path`, `level`, `posts_count`. Moon: `{"name","role","model","state"}`. `id` = `swarm:<first 12 hex of sha1 of the board path>`.
- **Note** adds: `color` ("gold"|"pink"|"cyan"|"lime"|"orange"|"violet"), `done` (bool), `body` (markdown), `rev` (first 12 hex of sha1 of the file content). Moon: `{"text","done"}`, one per `- [ ]` / `- [x]` line. `id` = `note:<file stem>`.

A system exists if it has a visible planet. The range applies to sessions and swarms (by `last`); notes always show. Tiny sessions (claude/opencode: output+reasoning < 500 tokens; agy: < 5 steps) never appear as planets. Destroyed planets do not appear.

### GET /api/swarm/<id>
`{"title","level","started","board_path","members":[{"name","role","model","state"}],"posts":[{"seq","at","from","to":[],"text"}]}`

### GET /api/stats?range=7d|30d|all
Counts EVERYTHING, including tiny and destroyed sessions (not the excluded ones, see Privacy).
```
{ "range",
  "days": [ {"date","claude":{"weight","share","messages","tokens":{...}}, "opencode":{same}, "agy":{"sessions","steps"}} ],
  "sessions": [ {"id","tool","title","system","last","turns","weight","share","tokens"} ],
  "systems": [ {"system","claude_share","opencode_share","sessions"} ],
  "models": [ {"tool","model","weight","share","messages"} ],
  "unknown_models": [] }
```
`days` has every date in the range, zeros included, oldest first. `sessions`: claude and opencode only, sorted by share within each tool, top 50 of each. Every `share` is within one tool and one range; tools are never added together.

### Notes and trash
- `POST /api/notes` `{title, body, color, system|null}` -> 201 + Note
- `PUT /api/notes/<stem>` any of `{title, body, color, system, done}` plus `rev` as last read -> Note. If `rev` is sent and the file has changed since, nothing is written: 409 `{"error", "note": <current Note>}`
- `POST /api/destroy` `{id}` -> `{"ok":true}`
- `GET /api/trash` -> `{"items":[{"id","kind","title","destroyed_at"}]}`
- `POST /api/restore` `{id}` -> `{"ok":true}`

There is no permanent delete.

## Weight
Claude: USD per million tokens at API list price (input / 5m cache write / 1h cache write / cache read / output). Source: https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-23.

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
opencode (mostly free models, no meaningful price): relative units input 1, output 5, reasoning 5, cache_read 0.1, cache_write 1.25, per million tokens.
The UI never shows weight as money. It shows `share` as %, and tokens in the detail view.

## Projects (system)
From the session's folder: `~/repos/<X>/...` -> `<X>`; `~/repos/<G>/<X>/...` -> `<X>` when `<G>` is a group folder (`group_dirs` in the git-ignored `config.local.json`); `~/repos` or a group folder itself -> `repos`; anything else -> `Khác`. `lab` is displayed as `Lab`. For a Claude session use the folder with the most messages.

## Privacy
Any session whose folder contains `/.orca/bots/counseling-bot` is dropped at reading time: never stored, shown or counted. Only metadata is stored (title, folder, model, times, token counts), never chat text. Source logs are opened read-only and never changed.

## scene.js interface
```js
import { createScene } from './scene.js';
const scene = createScene(containerElement, { onSelect(planetOrNull), onHover(planetOrNull) });
scene.setData({ systems, planets });  // called again on refresh: keep camera, selection and orbit angles; add and remove only what changed
scene.focus(id);                      // smooth camera move; null = overview
scene.explode(id);                    // Promise, resolves when the explosion ends and the planet is gone
scene.setPaused(bool);
scene.dispose();
```
Import map (in every html file): `three` -> `/vendor/three.module.js`, `three/addons/` -> `/vendor/addons/`. Also available: `/vendor/marked.esm.js`, `/vendor/purify.es.js`.

## Mock mode
With `?mock=1` in the page URL the frontend reads `/mock/universe.json`, `/mock/stats.json`, `/mock/swarm.json`, `/mock/trash.json` instead of `/api/...`, and keeps note changes in memory. For mock mode serve with `python3 -m http.server 8099 --bind 127.0.0.1 --directory web`.
