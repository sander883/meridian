# Meridian — CLAUDE.md

Autonomous DLMM liquidity provider agent for Meteora pools on Solana.

---

## Architecture Overview

```
index.js            Main entry: REPL + cron orchestration + Telegram bot polling
agent.js            ReAct loop (OpenRouter/OpenAI-compatible): LLM → tool call → repeat
config.js           Runtime config from user-config.json + .env; exposes config object
prompt.js           Builds system prompt per agent role (SCREENER / MANAGER / GENERAL)
state.js            Position registry (state.json): tracks bin ranges, OOR timestamps, notes
lessons.js          Learning engine: records closed-position perf, derives lessons, evolves thresholds
pool-memory.js      Per-pool deploy history + snapshots (pool-memory.json)
strategy-library.js Saved LP strategies (strategy-library.json)
briefing.js         Daily Telegram briefing (HTML)
telegram.js         Telegram bot: polling, notifications (deploy/close/swap/OOR)
hive-mind.js        Optional collective intelligence server sync
smart-wallets.js    KOL/alpha wallet tracker (smart-wallets.json)
token-blacklist.js  Permanent token blacklist (token-blacklist.json)
logger.js           Daily-rotating log files + action audit trail

tools/
  definitions.js    Tool schemas in OpenAI format (what LLM sees)
  executor.js       Tool dispatch: name → fn, safety checks, pre/post hooks
  dlmm.js           Meteora DLMM SDK wrapper (deploy, close, claim, positions, PnL)
  screening.js      Pool discovery from Meteora API
  wallet.js         SOL/token balances (Helius) + Jupiter swap
  token.js          Token info/holders/narrative (Jupiter API)
  study.js          Top LPer study via LPAgent API
```

---

## Agent Roles & Tool Access

Three agent roles filter which tools the LLM can call:

| Role | Purpose | Key Tools |
|------|---------|-----------|
| `SCREENER` | Find and deploy new positions | deploy_position, get_top_candidates, get_token_holders, check_smart_wallets_on_pool |
| `MANAGER` | Manage open positions | close_position, claim_fees, swap_token, get_position_pnl, set_position_note |
| `GENERAL` | Chat / manual commands | All tools |

Sets defined in `agent.js:6-7`. If you add a tool, also add it to the relevant set(s).

---

## Adding a New Tool

1. **`tools/definitions.js`** — Add OpenAI-format schema object to the `tools` array
2. **`tools/executor.js`** — Add `tool_name: functionImpl` to `toolMap`
3. **`agent.js`** — Add tool name to `MANAGER_TOOLS` and/or `SCREENER_TOOLS` if role-restricted
4. If the tool writes on-chain state, add it to `WRITE_TOOLS` in executor.js for safety checks

---

## Config System

`config.js` loads `user-config.json` at startup. Runtime mutations go through `update_config` tool (executor.js) which:
- Updates the live `config` object immediately
- Persists to `user-config.json`
- Restarts cron jobs if intervals changed

**Valid config keys and their sections:**

| Key | Section | Default |
|-----|---------|---------|
| minFeeActiveTvlRatio | screening | 0.05 |
| minTvl / maxTvl | screening | 10k / 150k |
| minActiveTvl | screening | 0 (off) |
| minVolume | screening | 500 |
| minVolume4h / minVolatility | screening | 0 / 0 (off) |
| minOrganic | screening | 60 |
| minHolders | screening | 500 |
| minMcap / maxMcap | screening | 150k / 10M |
| minBinStep / maxBinStep | screening | 80 / 125 |
| timeframe | screening | "5m" |
| category | screening | "trending" |
| minTokenFeesSol | screening | 30 |
| maxBundlersPct | screening | 30 |
| maxTop10Pct | screening | 60 |
| blockedLaunchpads | screening | [] |
| llmEnabled | llm | true |
| noLlmMinScore | screening | 50 |
| bidAskFlipEnabled | strategy | false |
| flipRangeDownsidePct / flipTriggerDropPct | strategy | 70 / 35 |
| flipAtRangeBottom / flipHoldMinutes | strategy | false / 240 |
| flipIndicatorEnabled / flipIndicatorInterval / flipIndicatorMaxWaitMin | strategy | false / 15_MINUTE / 30 |
| deployAmountSol | management | 0.5 |
| maxDeployAmount | risk | 50 |
| maxPositions | risk | 3 |
| gasReserve | management | 0.2 |
| positionSizePct | management | 0.35 |
| minSolToOpen | management | 0.55 |
| outOfRangeWaitMinutes | management | 30 |
| idleExitMinutes / idleExitMinVolume1h | management | 0 (off) / 2000 |
| managementIntervalMin | schedule | 10 |
| screeningIntervalMin | schedule | 30 |
| managementModel / screeningModel / generalModel | llm | openrouter/healer-alpha |

**`computeDeployAmount(walletSol)`** — scales position size with wallet balance (compounding). Formula: `clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)`.

---

## Position Lifecycle

1. **Deploy**: `deploy_position` → executor safety checks → `trackPosition()` in state.js → Telegram notify
2. **Monitor**: management cron → `getMyPositions()` → `getPositionPnl()` → OOR detection → pool-memory snapshots
3. **Close**: `close_position` → `recordPerformance()` in lessons.js → auto-swap base token to SOL → Telegram notify
4. **Learn**: `evolveThresholds()` runs on performance data → updates config.screening → persists to user-config.json

---

## Screener Safety Checks (executor.js)

Before `deploy_position` executes:
- `bin_step` must be within `[minBinStep, maxBinStep]`
- Position count must be below `maxPositions` (force-fresh scan, no cache)
- No duplicate pool allowed (same pool_address)
- No duplicate base token allowed (same base_mint in another pool)
- Deploy amount must include positive SOL (`amount_y` or `amount_sol`)
- Range width must be at least the configured safe bins floor (`minBinsBelow`, never below 35)
- Single-side SOL deploys must keep `bins_above=0`
- SOL balance must cover `amount_y + gasReserve`
- `blockedLaunchpads` enforced in `getTopCandidates()` before LLM sees candidates

---

## bins_below Calculation (SCREENER)

Linear formula based on pool volatility (set in screener prompt, `index.js`). The lower/upper bounds are configurable, with a hard safety floor of 35 bins:

```
bins_below = round(minBinsBelow + (volatility / 5) * (maxBinsBelow - minBinsBelow))
clamped to [minBinsBelow, maxBinsBelow]
```

- Volatility must be finite and > 0; zero/missing volatility is treated as an unusable feed
- Low valid volatility → minBinsBelow
- High volatility (5+) → maxBinsBelow
- Any value in between is valid (continuous, not tiered)

---

## Bid-Ask Flip

Enabled with `bidAskFlipEnabled` (bid_ask only, applies to positions deployed after enabling):

1. Deploy covers `flipRangeDownsidePct` below entry, overriding the volatility-scaled `bins_below`. An explicit `downside_pct` still wins.
2. When the active bin is `flipTriggerDropPct` below entry, `flipPosition()` (tools/dlmm.js) moves the bought tokens into a bid_ask above price, in the same position. SOL below price is untouched; no swap.
3. Withdraw + re-deposit is one atomic instruction. If price moves >3 bins before it lands it reverts and is retried with backoff.

`flipAtRangeBottom: true` adds a second, final flip once the active bin is below the range (all SOL has become tokens). A flip done below the range counts as both. `flipHoldActive()` pauses only the out-of-range and low-yield exits, for `flipHoldMinutes`.

`flipIndicatorEnabled: true` holds a due flip until `bounceTouch()` sees a lower-BB or bullish-Supertrend touch on `flipIndicatorInterval` candles (Agent Meridian chart API), or `flipIndicatorMaxWaitMin` passes. Missing data waits, it never blocks a flip for good.

Whether a position gets a second flip is fixed at deploy. Without `flipAtRangeBottom` each position flips once. Checked by the PnL poller (also while screening) and the management cycle, after which normal exits still apply. Decision logic is in `flip.js`; test with `npm run test:flip`. `state.json` keeps the original deposit in `flip.basis` so PnL % is not diluted by the re-deposit.

---

## Screening on the 5m Timeframe

The pool discovery API resets its `5m` counters on every 5-minute clock mark. Scheduled and management-triggered screenings go through `scheduleScreening()` (index.js), which delays them to 3:30–4:25 into the bucket (`screen-window.js`, test with `npm run test:window`). Manual screenings run immediately.

---

## Running Without an LLM

`llmEnabled: false` replaces only the screening decision: `deployByScore()` (index.js) ranks candidates by `degenScore`, requires `noLlmMinScore` (default 50) plus `getLoneCandidateSkipReason()`, always rejects rugpull/PVP flags and missing audit data, and deploys through the same executor safety checks. It tries the next candidate only when a safety check blocked the deploy, never after a failed transaction. `agentLoop()` returns immediately and position notes are ignored, so noted positions follow the normal close rules. Selection logic is in `score-picker.js`; test with `npm run test:score`.

---

## Telegram Commands

Handled directly in `index.js` (bypass LLM):

| Command | Action |
|---------|--------|
| `/positions` | List open positions with progress bar |
| `/close <n>` | Close position by list index |
| `/set <n> <note>` | Set note on position by list index |

Progress bar format: `[████████░░░░░░░░░░░░] 40%` (no bin numbers, no arrows)

---

## Wide-Range Deploys and Empty Positions

Ranges over 69 bins are created empty first, then funded in separate transactions. `addLiquidityWithRetry()` (tools/dlmm.js) retries with fresh pool state, only once the previous transaction can no longer land. Meteora may index only some of the funding transactions at first; `completeDeposits()` (deposits.js, `npm run test:deposits`) replaces the too-low deposit total with the known SOL amount, otherwise a new position shows false profit. If funding still fails, `closeEmptyPosition()` reclaims the rent. `closeLeftoverPositions()` (index.js) runs each management cycle and closes untracked positions that are empty on-chain; it never touches funded ones.

---

## Dead Pools

`minVolume4h` and `minVolatility` keep burst-then-quiet pools out at screening (missing 4h data rejects). `idleExitMinutes` lets the management cycle close a position whose pool did less than `idleExitMinVolume1h` in the last hour, only while it is unflipped and price is at most 20% below entry. Missing volume never closes. The pool and token then get a 4h cooldown. Rules are in `idle-pool.js`; test with `npm run test:idle`.

---

## Holder Checks (GMGN)

`maxFreshWalletPct` and `maxHandoutPct` (with `minHandoutWallets`) refuse a token right before deploy, in `getHolderSkipReason()` (index.js). Both are 0 = off and need a GMGN API key; when one is on and GMGN fails or the key is missing, the deploy is refused. A handout group is holders that received the token from one unnamed wallet and never bought. Holders that also bought are ignored, because trading apps move tokens between a user's own wallets. Rules are in `wallet-clusters.js`; test with `npm run test:clusters`. This is not a bubble map: GMGN's API has no cluster endpoint.

---

## Race Condition: Double Deploy

`_screeningLastTriggered` in index.js prevents concurrent screener invocations. Management cycle sets this before triggering screener. Also, `deploy_position` safety check uses `force: true` on `getMyPositions()` for a fresh count.

---

## Bundler Detection (token.js)

Two signals used in `getTokenHolders()`:
- `common_funder` — multiple wallets funded by same source
- `funded_same_window` — multiple wallets funded in same time window

**Thresholds in config**: `maxBundlersPct` (default 30%), `maxTop10Pct` (default 60%)
Jupiter audit API: `botHoldersPercentage` (5–25% is normal for legitimate tokens)

---

## Base Fee Calculation (dlmm.js)

Read from pool object at deploy time:
```js
const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
const actualBaseFee = baseFactor > 0
  ? parseFloat((baseFactor * actualBinStep / 1e6).toFixed(4))
  : null;
```

---

## Model Configuration

- Default model: `process.env.LLM_MODEL` or `openrouter/healer-alpha`
- Fallback on 502/503/529: `stepfun/step-3.5-flash:free` (2nd attempt), then retry
- Per-role models: `managementModel`, `screeningModel`, `generalModel` in user-config.json
- LM Studio: set `LLM_BASE_URL=http://localhost:1234/v1` and `LLM_API_KEY=lm-studio`
- `maxOutputTokens` minimum: 2048 (free models may have lower limits causing empty responses)

---

## Lessons System

`lessons.js` records closed position performance and auto-derives lessons. Key points:
- `getLessonsForPrompt({ agentType })` — injects relevant lessons into system prompt
- `evolveThresholds()` — adjusts screening thresholds based on winners vs losers
- Performance recorded via `recordPerformance()` called from executor.js after `close_position`
- **Known issue**: `evolveThresholds()` references `maxVolatility` and `minFeeTvlRatio` but config.js uses `minFeeActiveTvlRatio` and has no `maxVolatility` key — the evolution of these keys is a no-op

---

## Hive Mind (hive-mind.js)

Optional feature. Enabled by setting `HIVE_MIND_URL` and `HIVE_MIND_API_KEY` in `.env`.
Syncs lessons/deploys to a shared server, queries consensus patterns.
Not required for normal operation.

---

## Environment Variables

| Var | Required | Purpose |
|-----|----------|---------|
| `WALLET_PRIVATE_KEY` | Yes | Base58 or JSON array private key |
| `RPC_URL` | Yes | Solana RPC endpoint |
| `OPENROUTER_API_KEY` | Yes | LLM API key |
| `TELEGRAM_BOT_TOKEN` | No | Telegram notifications |
| `TELEGRAM_CHAT_ID` | No | Telegram chat target |
| `LLM_BASE_URL` | No | Override for local LLM (e.g. LM Studio) |
| `LLM_MODEL` | No | Override default model |
| `DRY_RUN` | No | Skip all on-chain transactions |
| `HIVE_MIND_URL` | No | Collective intelligence server |
| `HIVE_MIND_API_KEY` | No | Hive mind auth token |
| `HELIUS_API_KEY` | No | Enhanced wallet balance data |

---

## Known Issues / Tech Debt

- `lessons.js evolveThresholds()` evolves `maxVolatility` + `minFeeTvlRatio` (wrong key names — should be `minFeeActiveTvlRatio`; `maxVolatility` doesn't exist in config at all). The evolution is a no-op for those keys.
- `get_wallet_positions` tool (dlmm.js) is in definitions.js but not in MANAGER_TOOLS or SCREENER_TOOLS — only available in GENERAL role.
