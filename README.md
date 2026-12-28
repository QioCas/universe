<img src="web/logo.svg" alt="" width="96">

# universe

A personal web page that runs on your own computer and draws your AI work sessions as a 3D universe. Each project is a star; each AI session, note or swarm run is a planet.

- **Home**: a 3D space where everything floats. Drag planets and stars around, and press Rearrange to tidy up (a little different each time). Click a star to see the conversations of one project, or a planet to read its conversation and write to it. The conversations that a swarm started circle around the swarm, and stand under it in Chats
- **Statistics**: a calendar of one year of use, and the tokens Claude and Antigravity (agy) have used out of an estimated full week, in total and per day
- **Chats**: every conversation, those with a single agent and those of agent teams (swarms), grouped by project. A right click on one offers to open it alone on the page (Focus), show it in Orca, fork it (open a copy), rename it, compact it or delete it; a right click on a project starts a new chat there; Ctrl+B hides the list on the left. Type `/` in the writing box to choose a command or skill of the agent. Read an old one, or write to go on with it: the session runs in a tab of [Orca](https://github.com/stablyai/orca), and the answer appears on the page. A finished team can get more work too: the Claude session that led it opens again and continues on the same board. The chat shows whether your message was delivered and seen, and who is thinking
- **Notes**: Markdown notes that also open in Obsidian. Hidden for now: set `SHOW_NOTES` to `true` in `web/app.js` to get them back

This repo holds only source code and fake data. Your real data stays outside it, on your computer.

## Try it with fake data

```sh
python3 -m http.server 8099 --bind 127.0.0.1 --directory web
```

Open <http://127.0.0.1:8099/?mock=1>.

## Run it with your data

You need Python 3 (tested with 3.14) on Linux. There is nothing else to install.

```sh
./universe               # opens http://127.0.0.1:4321
./universe --no-browser
```

The server listens on `127.0.0.1` only. It only reads your logs, until you press **Delete**: then the note, the session or the folder of the swarm run goes to your computer's trash, and you can get it back from there. Right after a delete the page also offers Undo. The text of a conversation is read when you open it and is not stored.

Delete does not touch what a tool keeps outside its sessions, such as the list of your earlier inputs (`history.jsonl`) of Claude and Antigravity. The statistics keep the tokens of deleted sessions, and this page remembers their titles.

Orca is optional. Without it there are no weekly percentages, sessions cannot be continued from the page, and messages to a swarm do not reach the agents. The weekly percentages are the real ones; the tokens of a full week are an estimate from the logs on this computer.

| Environment variable | Default | Content |
|---|---|---|
| `UNIVERSE_DATA_DIR` | `~/.local/share/universe` | The page's own data |
| `UNIVERSE_IDEAS_DIR` | `~/repos/ideas` | Notes |
| `UNIVERSE_REPOS_DIR` | `~/repos` | Where swarm boards are searched, besides Orca's own worktrees in `~/orca/workspaces` |
| `UNIVERSE_CLAUDE_DIR` | `~/.claude/projects` | Claude Code logs |
| `UNIVERSE_OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | opencode data |
| `UNIVERSE_AGY_DB` | `~/.gemini/antigravity-cli/conversation_summaries.db` | agy data (its `conversations` folder must be next to this file) |

Project names come from the folders directly under `~/repos`. If one of them only groups other projects, copy `config.example.json` to `config.local.json` and list that folder in `group_dirs`.

## Development

```sh
python3 -m unittest discover -s tests
```

The API and how usage is measured: [CONTRACT.md](CONTRACT.md). Bundled libraries in `web/vendor/`: Three.js, marked, DOMPurify, KaTeX. The logos of the tools in `web/logos/` come from [lobe-icons](https://github.com/lobehub/lobe-icons).

## License

[MIT](LICENSE). The libraries in `web/vendor/` and the logos of the tools in `web/logos/` keep their own licenses. Claude, Antigravity and opencode are trademarks of their owners; this project is not connected with them.
