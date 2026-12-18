# AI trading engine

Connect an Alpaca account, test trading strategies on stocks, crypto or options, and let bots trade the ones that pass.

It runs on your own computer and uses Alpaca paper money by default. You control it from a local dashboard called the cockpit.

![Backtest Lab with stocks, ETFs and crypto to choose from](docs/backtest-lab.png)

## How it works

```mermaid
flowchart LR
  Pick[Pick a symbol] --> Test[Backtest strategies]
  Test --> Gate{Passes the checks?}
  Gate -- No --> Stop[No trading]
  Gate -- Yes --> Risk[Size the trade and check risk limits]
  Risk --> Alpaca[Send the order to Alpaca]
  Alpaca --> Journal[Record the result]
```

## What it does

- Tests nine strategies, including momentum, mean reversion, breakouts and options spreads. Type in any symbol or pick from the list.
- Runs several bots on one account. Each has its own budget, and a shared limit caps the total at risk.
- Cuts position sizes during a losing streak and stops opening trades past a set drawdown.
- Uses AI to explain backtests and answer questions about your account. It works with Claude, GPT, Gemini, OpenRouter, DeepSeek or a local model. The AI can't place orders.
- Keeps every trade and the account balance history in a local database.

## What it can trade today

| Market | Backtest | Bots place orders |
| --- | --- | --- |
| Options on US stocks and ETFs | Yes | Yes, put credit spreads |
| Stocks and ETFs | Yes | Not yet |
| Crypto | Yes | Not yet |

Only the options strategy has passed testing so far, so it is the only one connected to order placement.

| Strategy | Period | Return | Max drawdown | Passed |
| --- | --- | --- | --- | --- |
| SPY put credit spreads | 2019 to 2026 | +593% over 91 trades | 22.4% | Yes |
| BTC breakout | 2.5 years | -35% | | No |
| BTC mean reversion | 2.5 years | -12% to -16% | | No |

These are backtests after fees and slippage, and 91 trades is a small sample. The paper bots use stricter entry rules than the SPY backtest, so their results will differ. This is a personal project and not investment advice.

## Run it

You need Node 22.13 or later, pnpm, a free Alpaca paper account and an Alpha Vantage key. Historical options data needs a paid Alpha Vantage plan.

```sh
pnpm install
cp .env.example .env         # add your keys
pnpm build
pnpm -C artifacts/api-server run engine:cockpit   # http://localhost:8787
```

Starting the cockpit cancels any open orders on the connected account. Enabled bots then run every 15 minutes while the market is open.

Run the checks with `pnpm typecheck` and `pnpm test`.

## Safety

- Real-money trading is off. It needs `ALLOW_LIVE_LOCAL=true` and a separate switch on each bot.
- The cockpit is only reachable from your own computer, and keys saved in it are encrypted.

Built with TypeScript, Node.js, SQLite, Express and Vitest. The engine is in `artifacts/api-server/src/lib/engine`.
