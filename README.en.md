# dsh-usage-stats

[简体中文](README.md) | **English**

[![CI](https://github.com/axuan-1314/dsh-usage-stats/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-usage-stats/actions/workflows/ci.yml)
[![version](https://img.shields.io/github/v/tag/axuan-1314/dsh-usage-stats?label=version)](https://github.com/axuan-1314/dsh-usage-stats/tags)
[![license](https://img.shields.io/github/license/axuan-1314/dsh-usage-stats?label=license)](https://github.com/axuan-1314/dsh-usage-stats/blob/master/LICENSE)

A **Usage Statistics** plugin for the DeepSeek Harness (DSH) desktop settings page. It shows token usage with a **five-cell lifetime summary bar, a 52-week heatmap, trend lines, and a model-usage donut chart**. All data stays on your machine: zero uploads, zero runtime dependencies.

> [!NOTE]
> This is an unofficial community plugin and is not affiliated with DeepSeek. It only reads local session data and serves statistics on the loopback interface; data is stored under `$DSH_HOME/usage-stats/` (`~/.dsh/usage-stats/` when `DSH_HOME` is not set).

- **Current version**: 0.2.3 (see [CHANGELOG.md](CHANGELOG.md))
- **Host compatibility**: DSH 0.2.0-rc.2-based 0.2 / 0.3 lines and 0.4.x (per the `engines.dsh` range; web / headless / desktop profiles; the panel UI renders on web / desktop; multi-home setups follow `DSH_HOME`); DSH 0.4.0 tokenUsage v3 finish slot-clearing is supported
- **Requirements**: host Node >= 22.15 (historical backfill relies on `node:zlib` zstd decompression); **zero runtime dependencies** (no `npm install`)
- **Data & network**: `$DSH_HOME/usage-stats/` (defaults to `~/.dsh/usage-stats/`); loopback only, no telemetry, zero uploads
- **License**: MIT (see [LICENSE](LICENSE)) · Spec: [SPEC.md](SPEC.md) · Roadmap: [ROADMAP.md](ROADMAP.md)

## Features

- **Five-cell lifetime summary bar**: total tokens / peak single-day tokens / longest chat duration / current streak / longest streak, with compact numbers and exact values on hover.
- **52-week token heatmap**: GitHub-style grid with **Daily / Weekly / Cumulative** modes; hover or keyboard cursor shows day/week details.
- **Trend line**: **Today / Last 7 days / Last 30 days** (default Last 30 days), one line per model, clickable legend to hide/restore lines.
- **Model usage donut chart**: share and tokens per model for the selected range; models beyond the top 6 are merged into "Other models".
- **Historical session backfill**: automatically backfills all historical sessions when the Usage Statistics page is first opened (multi-frame zstd decompression, fork-prefix dedup), incremental and idempotent; it runs automatically once per instance, on the first open of the statistics page, and the footer "Backfill history" button runs it on demand with live progress; unload or demotion stops further writes.
- **Live updates**: light refresh every 60 seconds while the panel is open; the footer shows "Updated at HH:MM" with a manual Refresh button; the heatmap refreshes only when data or the date changes, retries automatically on the next tick after a failure, and keeps the footer stale ("partially updated") until recovery.
- **Keyboard access & themes**: the heatmap and trend line each use a single Tab stop (arrow keys / Home / End move the cursor); light/dark themes follow DSH.
- **Resilience**: loading / no data / failed states; a failure in one stream only degrades its own card with an inline Retry, and existing data stays visible with a stale hint and Retry; switching the time range never labels old data under the new range, and an empty range shows a "no usage in the selected range" message; a second DSH instance becomes a read-only mirror and takes over automatically, catching up increments, once the lock is free.

See [SPEC.md](SPEC.md) for interaction details and data formats.

## Install and upgrade

### Install

Pick one of the two channels (no `npm install` needed):

**1. GitHub tag tarball (recommended)**

```bash
dsh plugin --profile desktop add https://github.com/axuan-1314/dsh-usage-stats/archive/refs/tags/v0.2.3.tar.gz
# --profile may be web / headless / desktop
```

**2. Local clone (development / self-use)**

```bash
git clone https://github.com/axuan-1314/dsh-usage-stats.git
dsh plugin --profile desktop add <path-to-local-clone>
```

Verify the entry with `dsh --profile desktop --dump-config`. The plugin ships its own `cordis.patch.yml`, which takes effect automatically once loaded.

> After editing code or upgrading: the web profile reloads via HMR; desktop / headless need a restart. A local clone is linked with `link:`, so source edits need no reinstall.

### Upgrade

DSH plugins do not auto-update. To upgrade, re-run the install command with the new tag:

```bash
dsh plugin --profile desktop add https://github.com/axuan-1314/dsh-usage-stats/archive/refs/tags/v0.2.3.tar.gz
```

Statistics live outside the plugin package (`$DSH_HOME/usage-stats/`), so upgrading, uninstalling, or reinstalling never deletes existing data.

### Verification

1. Restart DSH and open Settings — a "Usage Statistics" section appears;
2. The first open of the Usage Statistics page triggers one background backfill; the empty slot shows "Backfilling historical sessions…" and "scanned X/Y sessions", and the panel refreshes automatically when it finishes (a large history may take a few minutes);
3. Click "Backfill history" in the footer to pick up historical increments manually and follow progress ("Backfilling… scanned X/Y sessions");
4. Once the summary bar, heatmap, trend lines, and model donut show data, the plugin is active; you can also query `GET /api/dsh-usage-stats/summary` on loopback.

## Data & privacy

- **Storage**: defaults to `$DSH_HOME/usage-stats/` (`~/.dsh/usage-stats/` when `DSH_HOME` is not set), configurable via `storageRoot`; sessions default to `$DSH_HOME/sessions/`, configurable via `sessionsRoot`.
- **Files**: `records-YYYY-MM.jsonl` (monthly incremental ledger, single source of truth), `daily/YYYY-MM-DD.json` (daily aggregate cache, rebuildable from the ledger), `backfill-marker.json` (backfill cursor), `lock` (single-writer lock).
- **Network**: the only path is the kernel webServer same-origin reverse proxy on loopback; read routes allow GET/HEAD only, and only `/backfill` accepts POST; no telemetry, zero uploads.
- **Token definitions**: sum of four buckets (uncachedInput + output + cacheRead + cacheWrite); the fold semantics match the official tokenUsage projection and reconcile with the official trajectory "usage" tab.
- **Config keys**: `enabled` (default `true`), `storageRoot`, `sessionsRoot`; unknown keys are rejected with an error.

## Rollback & uninstall

1. **Disable**: set `enabled` to `false` in the profile's `cordis.patch.yml` (or bundle patch). The web profile applies it via HMR; desktop / headless need a restart.
2. **Uninstall**: `dsh plugin --profile desktop remove dsh-usage-stats`.
3. **Clear data**: delete `$DSH_HOME/usage-stats/` (default `~/.dsh/usage-stats/`); the next open of the statistics page backfills again.

## FAQ

**Where does the data come from?**
The live path subscribes to the host `session/event` stream and writes net increments using the official tokenUsage fold semantics; the historical path backfills session files under `$DSH_HOME/sessions/` (multi-frame zstd decompression, fork prefixes trimmed to avoid double counting). Both share one state machine and cursor, so nothing is counted twice.

**Will restarting or upgrading recompute or double-count?**
No. The ledger is the single source of truth; backfill only adds increments after each session's cursor, and unchanged sessions are skipped without decompression (the mtime marker covers every session processed in a round and is written even when no new records were added).

**Why does the panel show "No usage data yet" first?**
The first open of the Usage Statistics page triggers a background backfill; the empty slot shows "Backfilling historical sessions…" with progress, and the panel refreshes automatically when it finishes. You can also click Refresh or wait for the 60-second refresh. Automatic backfill runs once per instance, on the first open of the statistics page; click "Backfill history" in the footer to pick up historical increments later.

**Does it freeze the UI?**
Backfill runs asynchronously in shards (it yields before the next session every 4 sessions, or when more than 8 ms has passed since the last yield), so it does not block the host. While the panel is open it sends only a few light requests every 60 seconds; the heatmap refreshes only when data or the date changes and retries on the next tick after a failure. A large first-time backfill may take a few minutes, but the app stays usable.

**What happens with two DSH instances open?**
A single-writer lock ensures only one instance collects; the other is a read-only mirror that does not collect or backfill, its panel still works, and it takes over automatically to catch up increments once the lock is free.

**How do I clear statistics?**
Quit DSH and delete `$DSH_HOME/usage-stats/` (default `~/.dsh/usage-stats/`).

## Known limitations

- Live fold slots are kept in memory and lost on restart; a replacement window spanning a restart can very rarely double-count.
- Backfill model attribution depends on an in-session `request/header`; missing headers are recorded as unknown.
- Longest chat duration is computed from per-(session, day) ranges, so multi-day sessions are truncated per day (an approximation).
- Automatic backfill runs only once per instance (on the first open of the statistics page); click "Backfill history" to pick up historical increments afterwards.
- Multi-frame zstd boundaries are located by magic-number scanning; frames that fail to decompress are skipped and counted.
- The heatmap covers the latest 52 calendar weeks; older usage only counts toward full-period metrics such as the summary bar.
- Weekly / cumulative heatmap hover cards use the week's last date (Saturday) and the week total.
- The trend hover card lists at most 8 model rows, noting "and N more models not listed".

## Development & testing

Requires Node.js >= 22.15.

```bash
npm test       # node --test: all unit and integration tests
npm run check  # syntax check for the five lib files
```

- Code layout: `lib/index.js` (host wiring and backfill), `lib/fold.js` (fold state machine), `lib/store.js` (persistence and single-writer lock), `lib/aggregate.js` (pure aggregation), `lib/client.js` (settings-page UI).
- API: `GET /api/dsh-usage-stats/summary`, `/heatmap?days=` (default 366, 0 = all), `/trend?days=1|7|30`, `/models?days=7|30`, `/backfill/status`; `POST /backfill` (202 accept-style).
- Debug log: set `DSH_USAGE_STATS_DEBUG=1` to print to stderr.
- See [SPEC.md](SPEC.md) for implementation details and boundaries.

## Documentation

- [SPEC.md](SPEC.md): technical specification and data formats
- [CHANGELOG.md](CHANGELOG.md): release history
- [ROADMAP.md](ROADMAP.md): roadmap and design trade-offs

## License

[MIT](LICENSE)
