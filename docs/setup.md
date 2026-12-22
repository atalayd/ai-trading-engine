# Setup and notes

## Connect real services

All of these are optional. Copy `.env.example` to `.env`, fill in what you have and restart.

- Alpaca paper keys (`APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`) switch the bots from the simulator to your own paper account. Paper keys start with PK. At startup the engine refuses a live key, a live base URL or half a key pair, and no setting turns live trading on. The engine reads broker keys from `.env` only, and the Settings tab will not accept them.
- An Alpha Vantage key (`ALPHA_VANTAGE_API_KEY`) lets the Lab test real symbols. Historical option chains need a paid plan.
- An AI key for Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek, MiMo or a local OpenAI-compatible server gives the Chat tab real answers. Without one, Chat gives fixed answers that are labelled as demo replies. In the Lab, set Judge to "Gate, plus an AI comment" and the first provider you set up adds a short comment to the results. Add keys in Settings or in `.env`, using the variable names from `.env.example` (Gemini's is `GOOGLE_API_KEY`).

On a paper account, running bots trade every 15 minutes while the US market is open (`COCKPIT_SCHEDULER_MIN` changes that). Starting the dashboard never cancels orders. To cancel them, use the "Cancel open paper orders" button in Settings.

The demo and the tests never reach Alpaca, Alpha Vantage or an AI provider.

## Backtest Lab

![Included results in the Backtest Lab, with each run's trade count, drawdown, five gate checks and verdict](backtest-lab.png)

Without a market data key the Lab uses made-up prices for two synthetic symbols, DEMO and DEMO/USD. The Lab also scores the last week, month, 3 months and 1 to 3 years of each run on their own. A strategy that fails over the full run but passes in a recent window that has trades in it is marked "recent only", since it may only have worked lately. The Lab then redraws the trades at random 1,000 times and counts how many of those runs end with a gain.

For each included run, [`backtests.json`](../data/sample/backtests.json) holds the symbol, strategy, period, trade count, maximum drawdown and whether each check passed. Press "Run again" on a run to run the same strategy yourself and see every number for your run. Nothing in the file comes from a brokerage account.

## Bots

![Bots tab with three example bots](bots.png)

Each bot has its own budget and risk profile. You can start and pause bots one at a time or stop all of them with one button, and the Journal lists every trade.

Trades are sized with the Kelly formula, which turns the win rate and the size of wins against losses into a share of the budget to risk. Bots bet a quarter of that share on the conservative profile and half on the aggressive one, and never more than 1% (conservative) or 3% (aggressive) of their budget on a single trade. Above the bots, a governor adds up the worst-case loss of every open spread and blocks new trades once that reaches 10% of account equity (conservative) or 25% (aggressive).

## Demo mode

The broker is a simulator. It prices a synthetic option chain with Black-Scholes, the standard formula for what an option is worth. Orders fill at the worse of the two quoted prices, as they would at a real broker: sells at the bid, the highest price a buyer offers, and buys at the ask, the lowest price a seller accepts. Spreads that reach expiry are settled. A simulated day skips weekends and US market holidays. Demo prices have no link to any real market.

## Your data

There are no user accounts. Each person runs their own copy on their own computer and keeps its data in local SQLite files. Demo data is in `artifacts/api-server/demo.db`, and a paper account's journal is in `engine.db` next to it. Delete `demo.db` to start the demo over.

The dashboard listens on 127.0.0.1 only, and every request that changes something needs a token the page receives when it loads.
