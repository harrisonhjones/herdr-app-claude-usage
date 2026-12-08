# herdr-app-claude-usage

A [herdr-app](https://herdr.dev/) mod that shows your Claude plan usage (5-hour and weekly limits) in the status bar, with a click-to-open popup for detail. A lightweight alternative to [herdr-claude-usage](https://github.com/cunderw/herdr-claude-usage), modelled on [herdr-app-openrouter-usage](https://github.com/harrisonhjones/herdr-app-openrouter-usage).

![Status bar showing the Claude starburst icon with 5-hour and weekly usage](preview.png)

![Claude usage popup showing the 5-hour and weekly limits with reset times](popup.png)

## What it does

- Status bar chip, e.g. `✱ 5h 2% · 7d 0%`, refreshed every 3 minutes. Percentages turn amber at 80% and red at 95%; the icon follows the worst limit (including per-model weekly limits that aren't shown).
- Click the chip for a popup: plan, every limit with a progress bar and reset time, extra-usage spend if enabled, and manual refresh.
- **Configure** (in the popup): toggle the 5-hour usage / 5-hour reset countdown / weekly usage / weekly reset countdown segments, and optionally set the Claude config folder (default `~/.claude`).

## How usage is read

Same source as [herdr-claude-usage](https://github.com/cunderw/herdr-claude-usage): `GET https://api.anthropic.com/api/oauth/usage` with Claude Code's own OAuth token (`~/.claude/.credentials.json`, or the Keychain on macOS). Nothing to paste or set up. The token is read for each fetch, sent only to api.anthropic.com, and never stored in shared state or shown. If the sign-in has expired, open Claude Code once to refresh it. No transcript scanning, cost estimates or forecasts.

## Requirements

- [herdr-app](https://herdr.dev/) 0.1.18 or newer
- [Claude Code](https://claude.com/claude-code) installed and signed in (Claude subscription plan)

## Install

1. Link or copy `mods/claude-usage/` into `~/.config/herdr-app/mods/` (on Windows use a junction: `New-Item -ItemType Junction`).
2. Add a block to your layout's status row (see `layouts/claude-usage-status-bar.json`):

```json
{ "id": "status-claude", "type": "block", "content": { "mod": "claude-usage", "props": { "chip": true } }, "size": { "px": 125 } }
```

Add `"hint": true` to props to show the command-palette hint after the chip (omit it if another block already does). The block needs roughly 125px for the default chip, more with the reset countdowns on. Without `chip`, the mod renders a standalone status bar.

## License

MIT
