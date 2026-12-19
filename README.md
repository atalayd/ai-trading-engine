# AI Trading Engine

A dashboard that runs on your own computer. You use it to backtest trading strategies and to run bots on an Alpaca paper account. A bot can only trade a strategy that passed a fixed set of backtest checks, and the engine refuses to connect to a live account.

![Overview tab in demo mode with the equity curve of a simulated account](docs/overview.png)

## What you can do

- Browse the verdicts of 173 backtests from the developer's own research, with the period each one covers and the checks it passed or failed.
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

Then open http://localhost:8787. Set `COCKPIT_PORT` if that port is taken. With no `.env` file the dashboard opens in demo mode: a simulated account holding $100,000 of made-up money, three example bots and 80 trading days that have already played out. The banner at the top says "Demo mode: simulated account, sample data". Press "Run one simulated day" on the Overview tab to play the next trading day. Weekends and US market holidays are skipped.

There are no user accounts. Each person runs their own copy on their own computer. A new copy comes with the same included results and a fresh demo account, and keeps its data in local SQLite files.

![Included results in the Backtest Lab, with each run's trade count, drawdown, five gate checks and verdict](docs/backtest-lab.png)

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

The promotion gate wants at least 30 trades, a profit factor of 1.3 or more, a positive average result per trade, a drawdown no deeper than 30% and a total return of at least 0%. Profit factor is the money won on winning trades divided by the money lost on losing ones, so 1.3 means $1.30 won for every $1 lost. Drawdown is the biggest fall from a high point before the account recovers.

The Lab also scores the last week, month, 3 months and 1 to 3 years of each run on their own. A strategy that fails over the full run but passes in a recent window that has trades in it is marked "recent only", since it may only have worked lately. The Lab then redraws the trades at random 1,000 times and counts how many of those runs end with a gain.

Bots trade one strategy, put credit spreads on US options, because it is the only one that passed the gate. A put credit spread sells a put option below the current price and buys a cheaper put further down. The bot is paid up front, and the most it can lose is known the moment the trade opens. The stock and crypto strategies stay in the Lab.

Each trade is sized with the Kelly formula, which turns the win rate and the size of wins against losses into a share of the budget to risk. Bots bet a quarter of that share on the conservative profile and half on the aggressive one, and never more than 1% (conservative) or 3% (aggressive) of their budget on a single trade. Above the bots, a governor adds up the worst-case loss of every open spread and blocks new trades once that reaches 10% of account equity (conservative) or 25% (aggressive).

In demo mode the broker is a simulator. It prices a synthetic option chain with Black-Scholes, the standard formula for what an option is worth. Orders fill at the worse of the two quoted prices, as they would at a real broker: sells at the bid, the highest price a buyer offers, and buys at the ask, the lowest price a seller accepts. Spreads that reach expiry are settled.

The included results live in [`data/sample/backtests.json`](data/sample/backtests.json) as plain JSON. For each run the file holds the symbol, strategy, period, trade count, maximum drawdown and whether each gate check passed. The developer keeps the return figures of his own runs private, so they are not in the file. Press "Run again" on a run in the Lab to test it yourself and see all the numbers. Nothing in the file comes from a brokerage account.

![A Lab run on the synthetic symbol DEMO with its equity curve, results row and gate checks](docs/synthetic-run.png)

## Connect real services (optional)

Copy `.env.example` to `.env`, fill in what you have and restart.

- Alpaca paper keys (`APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`) switch the bots from the simulator to your own paper account. Paper keys start with PK. At startup the engine refuses a live key, a live base URL or half a key pair, and no setting turns live trading on. The engine reads broker keys from `.env` only, and the Settings tab will not accept them.
- An Alpha Vantage key (`ALPHA_VANTAGE_API_KEY`) lets the Lab test real symbols. Historical option chains need a paid plan.
- An AI key for Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek, MiMo or a local OpenAI-compatible server gives the Chat tab real answers. In the Lab, set Judge to "Gate, plus an AI comment" and the first provider you set up adds a short comment to the results. Add keys in Settings or in `.env`, using the variable names from `.env.example` (Gemini's is `GOOGLE_API_KEY`).

The AI answers questions in Chat and comments on Lab results. It cannot place, change or cancel orders, and bots follow the gate and the sizing rules above without asking it.

On a paper account, running bots trade every 15 minutes while the US market is open (`COCKPIT_SCHEDULER_MIN` changes that). Starting the dashboard never cancels orders. To cancel them, use the "Cancel open paper orders" button in Settings.

![Bots tab with three example bots](docs/bots.png)

## Good to know

- A backtest is not a forecast. The included results replay strategies on past prices with estimated fees and slippage taken out, and 170 of the 173 failed the gate.
- Demo prices come from a seeded random walk and have no link to any real market.
- Demo data is kept in `artifacts/api-server/demo.db` and a paper account's journal in `engine.db` next to it. Delete `demo.db` to start the demo over.
- The dashboard listens on 127.0.0.1 only, and every request that changes something needs a token the page receives when it loads.
- `pnpm typecheck`, `pnpm test` and `pnpm build` run the checks.
- This is research and paper trading software, and nothing here is investment advice.

## Licence

MIT. See [LICENSE](LICENSE).
