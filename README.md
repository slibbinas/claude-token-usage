# Token usage

A Claude Code mod: a pane beside the chat that shows which of your sessions is eating your plan limit.

<img src="docs/pane.png" alt="The Token usage pane: 5-hour and weekly limits with a forecast, then the working sessions with their context bar and the tokens they used in the last hour and day" width="453">

- **Plan limits**: the 5-hour and weekly windows, how full they are, when they reset, and a forecast at
  the current pace ("at this pace it runs out in 45 min (~14:20)" in red, the bar turning red with it).
- **Sessions**: each session of the current account with its title, whether it is working right now (●),
  how full its context is (a thin bar and %), and the tokens it used in the last hour and the last day.
  Sorted by the last hour or the last day; "Working" (default) or "All" sessions.
- **Compact**: an idle session whose context is 70 % or more gets a small "compact" link; after you confirm,
  the session is sent `/compact`.

Made for the Claude desktop app's Code tab on Windows. It also runs in the terminal, without the bars.

## Install

At the prompt of a Claude Code session:

```
/plugin install token-usage --marketplace slibbinas/claude-token-usage
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it available in every session).
From a shell:

```
claude plugin install token-usage --marketplace slibbinas/claude-token-usage
```

## Use

- `/token-usage` opens or closes the pane.
- In the desktop app, right-click a message in the chat and pick **Token usage pane**.

<img src="docs/menu.png" alt="The right-click menu on a message, with the Token usage pane row" width="261">

The pane refreshes every 60 seconds while it is open, and reads nothing while it is closed.

## How it counts

- **Tokens** come from the transcripts Claude Code writes to `~/.claude/projects/**/*.jsonl`: only the
  `usage` numbers, time and model of each assistant response. No message text is read into the pane,
  kept or sent anywhere. Subagent transcripts count for their parent session.
- **Weighted tokens**: input ×1, cache write ×1.25, cache read ×0.1, output ×5, the ratios of the API prices.
  Anthropic does not publish how tokens turn into plan-limit percent, so this is an estimate of which session
  costs the most, not a share of the limit.
- **Plan limits** come from the desktop app (`get_usage`); while the app does not answer, the last values it
  gave are shown.
- **Forecast**: the average pace since the window started (reset time minus 5 hours or 7 days).
- **Context %** is the last response's tokens of a 1M window.
- **Working** means the session's transcript changed in the last 2 minutes.
- **Titles and the account** come from the desktop app's session list
  (`%LOCALAPPDATA%\Claude-Data\*\claude-code-sessions`, Windows). Only sessions of the account the pane is
  open in are listed, plus sessions the app does not know. Elsewhere a session is named by its project folder.
- A small cache (`%LOCALAPPDATA%\ClaudeTokenUsage`, or `~/.cache/claude-token-usage`) remembers how far each
  transcript was read, so a refresh reads only what was appended: the first count of a day's transcripts
  takes a few seconds, later ones a fraction of a second.

## Requirements

- Claude Code 2.1.287 or later (mods); the desktop app bundles its own Claude Code.
- Node.js on `PATH` (the counter is a small Node script).

## License

MIT
