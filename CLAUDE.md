# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

A local, single-user web page that draws AI work sessions (Claude Code, opencode, agy), Markdown notes and swarm runs as a 3D universe. Linux, Python 3 standard library only, plain ES modules. No dependencies, build step, linter, CDN or network calls beyond its own server.

## Commands

```sh
python3 -m unittest discover -s tests                        # all tests
python3 -m unittest tests.test_universe.TestRemoval          # one class (append .test_name for one test)
./universe --no-browser                                      # real data, http://127.0.0.1:4321
python3 -m http.server 8099 --bind 127.0.0.1 --directory web # fake data, open /?mock=1
python3 web/mock/make_mock.py                                # regenerate (overwrites) web/mock/*.json
```

If a server is already on port 4321, `./universe` only reuses it and exits: stop the old one to see backend changes.

## Contract first

`CONTRACT.md` is the specification: HTTP API and response shapes, the `scene.js` interface, token units, weight/price table, weekly-limit estimate, project mapping and privacy rules. Read it before changing behavior on either side, and update it with the change. An API change also reaches the mock mode (`web/app.js` has its own in-memory mock of the API, fed by `web/mock/`).

## Architecture

**Backend (`server/`)**
- `app.py`: HTTP routing, static files, Host and `X-Universe` header checks. `store.py` (`UniverseStore`) sits behind it and owns all state and aggregation.
- Scanning: `readers.py` (with `agy.py` for agy's per-conversation databases) reads each tool's logs incrementally in a background thread into `history.db` (SQLite, metadata and token counts only). Swarm boards are scanned into memory. `state.json` records destroyed items. Both live in the data dir.
- Conversations: `conversation.py` reads them from the source log on each request; chat text is never stored.
- `commands.py`: the slash commands suggested in the writing box: a built-in list per tool, and skills, plugins and commands found on disk.
- Talking to agents: `orca.py` wraps the Orca CLI, `talk.py` finds or opens a session's tab and types into it, `board.py` posts to a swarm board and wakes its members. Orca is optional, so everything must work without it.
- Destroy/restore: `removal.py` and `trash.py` move data to the freedesktop trash.
- `config.py`: paths (overridable with `UNIVERSE_*` environment variables, see README) and shared helpers.

**Frontend (`web/`)**
- `app.js` holds page state, requests, polling, tabs and scene wiring; `panels.js`, `chat.js`, `stats.js` render the DOM; `math.js` draws formulas; `scene.js` and `planets.js` are the Three.js scene, reachable only through the interface in CONTRACT.md (`scene-demo.html` runs it alone).
- `vendor/` (Three.js, marked, DOMPurify, KaTeX) is loaded through an import map that each HTML file declares. UI text is English.

## Rules

- Source logs are opened read-only. Only Destroy removes anything, and it goes to the trash, all files or none.
- Sessions under `/.orca/bots/counseling-bot` are dropped at reading time: never stored, shown or counted.
- Text from the page never becomes part of a command line.
- Tests build temporary paths and block the real Orca binary (`setUpModule`); new tests must not touch real user data.
- The repo holds only source and fake data. `config.local.json` (`group_dirs`, see `config.example.json`) and `.swarm/` are git-ignored.
