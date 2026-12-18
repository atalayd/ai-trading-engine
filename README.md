# AI Trading Engine

A dashboard that runs on your own computer for backtesting trading strategies and running bots on an Alpaca paper account. A bot can only trade a strategy that passed a fixed set of backtest checks, and the engine refuses to connect to a live account.

![Overview tab in demo mode with the equity curve of a simulated account](docs/overview.png)

## What you can do

- Browse 173 backtests from the developer's own research, with the period each one covers and the checks it passed or failed.
- Run new backtests in the Backtest Lab. Without a market data key the Lab uses made-up prices for two synthetic symbols, DEMO and DEMO/USD.
- Create bots with their own budget and risk profile, start and pause them, or stop every bot with one button.
- Read every trade in the journal and watch how much of the account's risk cap is in use.
- Ask the Chat tab how the engine works. With no AI key it gives fixed answers that are labelled as demo replies.

## Try it in two minutes

You need Node 22.13 or later and pnpm 10.

```sh
git clone https://github.com/atalayd/ai-trading-engine.git
cd ai-trading-engine
pnpm install
pnpm start
```

Then open http://localhost:8787. With no `.env` file the dashboard opens in demo mode: a simulated account holding $100,000 of made-up money, three example bots and 80 trading days that have already played out. The banner at the top says "Demo mode: simulated account, sample data". Press "Run one simulated day" on the Overview tab to move the clock forward a day.

Nobody signs in anywhere: each person runs the engine on their own computer and keeps their data in a local SQLite file.

![Backtest Lab with a bundled result and the five gate checks](docs/backtest-lab.png)

## How it works

```mermaid
flowchart LR
  Lab[Backtest Lab] --> Gate{Promotion gate}
  Gate -- fails --> No[Bots cannot trade it]
  Gate -- passes --> Bot[Bot sizes a put spread]
  Bot --> Cap{Account risk cap}
  Cap -- room left --> Broker[Simulator or Alpaca paper]
  Broker --> Journal[(SQLite journal)]
```

The promotion gate wants at least 30 trades, a profit factor of 1.3 or more, a positive average result per trade, a drawdown no deeper than 30% and a total return of at least 0%. The Lab also scores the last week, month, 3 months and 1 to 3 years of each run on their own, so you can see whether a strategy still works lately, and redraws the trades at random 1,000 times to show how often a run like it would finish with a gain.

Bots trade one strategy, put credit spreads on US options, because it is the only one that passed the gate. The stock and crypto strategies stay in the Lab. A bot sizes each trade with a fraction of the Kelly bet, capped at 1% of its budget per trade on the conservative profile and 3% on the aggressive one. Above the bots, a governor adds up the worst-case loss of every open spread and blocks new trades once that reaches 10% of account equity (conservative) or 25% (aggressive).

In demo mode the broker is a simulator. It fills orders at the bid or ask of a synthetic option chain priced with Black-Scholes, and settles spreads that expire.

The included results live in [`data/sample/backtests.json`](data/sample/backtests.json) as plain JSON. They hold backtest metrics only: symbol, strategy, period, trade count, return, drawdown, profit factor, win rate and the gate checks. Nothing in it comes from a brokerage account.

![A synthetic rerun in the Lab with the equity curve and the window table](docs/synthetic-run.png)

## Connect real services (optional)

Copy `.env.example` to `.env`, fill in what you have and restart.

- Alpaca paper keys (`APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`) switch the bots from the simulator to your own paper account. Paper keys start with PK. At startup the engine refuses a live key, a live base URL or half a key pair, and no setting turns live trading on. The engine reads broker keys from `.env` only, and the Settings tab will not accept them.
- An Alpha Vantage key (`ALPHA_VANTAGE_API_KEY`) lets the Lab test real symbols. Historical option chains need a paid plan.
- An AI key for Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek, MiMo or a local OpenAI-compatible server gives the Chat tab real answers and adds an AI comment to Lab results. Add it in Settings or in `.env`. The AI can read results but cannot place orders.

On a paper account, running bots trade every 15 minutes while the US market is open (`COCKPIT_SCHEDULER_MIN` changes that). Starting the dashboard never cancels orders. To cancel them, use the "Cancel open paper orders" button in Settings.

![Bots tab with three example bots](docs/bots.png)

## Good to know

- A backtest is not a forecast. The included results show how strategies did on past prices after estimated fees and slippage, and 170 of the 173 failed the gate.
- Demo prices come from a seeded random walk. They let you try the app without keys and say nothing about any real market.
- Demo data is kept in `artifacts/api-server/demo.db` and a paper account's journal in `engine.db` next to it. Delete `demo.db` to start the demo over.
- The dashboard listens on 127.0.0.1 only, and every request that changes something needs a token the page receives when it loads.
- `pnpm typecheck`, `pnpm test` and `pnpm build` run the checks.
- This is research and paper trading software, and nothing here is investment advice.

## Licence

MIT. See [LICENSE](LICENSE).
