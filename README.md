# AI trading engine

A trading engine that runs on your own machine, sells SPY put credit spreads on an Alpaca paper account, and refuses to trade any strategy that fails its backtest.

Every strategy is tested against historical data with fees and slippage included. The two crypto strategies lost money in those tests, so the engine blocks them.

## What it does

1. Pulls option chains and finds a put spread near 0.20 delta.
2. Sizes the trade with fractional Kelly, capped per trade and across all open positions. Size shrinks during a drawdown and new entries stop past a limit.
3. Places the spread on Alpaca as a multi-leg order.
4. Closes it at 50% of max profit, at a loss of twice the credit, or at 21 days to expiry.
5. Records every trade and equity reading in a local SQLite file.

A local dashboard, called the cockpit, manages bots, runs backtests and shows the journal. Language models can comment on a strategy or answer questions in the cockpit. They never place orders or decide whether a strategy passes.

## Backtest results

| Strategy | Period | Result | Gate |
| --- | --- | --- | --- |
| SPY put credit spreads | 2019 to 2026 | +593%, 91 trades, 58% wins, profit factor 3.80, max drawdown 22.4%, Sharpe 0.92 | Pass |
| BTC breakout, 15 min | 2.5 years | -35% | Fail |
| BTC mean reversion, 15 min | 2.5 years | -12% to -16% | Fail |

To pass the gate, a strategy needs at least 30 trades, a profit factor of 1.3 or more, positive expectancy, and a drawdown under 30% after fees and slippage.

These numbers need context:

- They are backtests. 91 trades on one underlying is a small sample.
- The paper engine uses stricter entry filters than the backtest (25% maximum bid/ask spread instead of 60%, and 30 to 45 days to expiry instead of 20 to 50), so it trades less often and its results will differ.
- Adding QQQ did not diversify the strategy. It was about 0.93 correlated with SPY, so it mostly added risk.

This is a personal project, not investment advice.

## Run it

You need Node 22.13 or later (for `node:sqlite`), pnpm, a free Alpaca paper account and an Alpha Vantage key. Historical option chains need a paid Alpha Vantage plan.

```sh
pnpm install
cp .env.example .env         # add your keys
pnpm build
```

```sh
pnpm -C artifacts/api-server run engine:cockpit     # dashboard at http://localhost:8787
pnpm -C artifacts/api-server run engine:paper       # one cycle every hour
pnpm -C artifacts/api-server run engine:backtest    # set BT_START and BT_END
pnpm -C artifacts/api-server run engine:validate    # crypto strategies against the gate
```

```sh
pnpm typecheck
pnpm test
```

Starting the cockpit cancels any open orders on the connected account, then runs enabled bots every 15 minutes during market hours. Set `COCKPIT_SCHEDULER_MIN=0` to turn the schedule off.

## Live trading

The engine uses Alpaca's paper endpoint unless `ALLOW_LIVE_LOCAL=true` is set, and each bot must also be switched to live separately. The cockpit listens on `127.0.0.1` only, and API keys saved in its settings are encrypted with AES-256-GCM.

## Code layout

Everything is in `artifacts/api-server/src`.

| Path | Contents |
| --- | --- |
| `lib/engine/riskEngine.ts` | Position sizing and drawdown limits |
| `lib/engine/strategies` | Option and bar-based strategies |
| `lib/engine/backtest` | Backtest harnesses and the promotion gate |
| `lib/engine/botsEngine.ts` | Runs several bots under a shared risk cap |
| `lib/engine/volPremiumLive.ts` | The paper trading cycle |
| `lib/data`, `lib/storage` | Market data and SQLite |
| `scripts` | Command line entry points and the cockpit |

## Stack

Node.js, TypeScript, SQLite, Express, Vitest, esbuild
