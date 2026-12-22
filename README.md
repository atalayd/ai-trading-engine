# AI Trading Engine

My engine turned down 170 of the 173 backtests I ran, because a strategy has to pass five checks before a bot may trade it. It is a paper trading dashboard that runs on your own computer and refuses to connect to a live account.

![173 backtests, drawn as tiles, move towards five checks. 29 stop at the trade count and 141 at profit factor. Three pass all five and turn green, and pointing at one shows it is a put credit spread on QQQ.](docs/gate.gif)

[Try a one-minute version in your browser](https://www.atalaydurdu.com/#projects/ai-trading-engine). There is nothing to install and its data is made up. It is a simpler illustration with four checks, so run the app for the real 173.

## Things to try

1. In the browser version, run all four strategies and see which ones reach the paper account. Watch the Dip buyer to the end.
2. In the app, point at the red pile in front of Profit factor and look for a run that made hundreds of trades. The label says which checks it failed.
3. Click a green tile, press Run again, and read the Recent windows table. The strategy runs on made-up prices with all its numbers showing, and one row does not pass. Find out why.

## How it works

```mermaid
%%{init: {"flowchart": {"rankSpacing": 26, "nodeSpacing": 22}}}%%
flowchart LR
  Lab["Backtest<br/>Lab"] --> Gate["Five<br/>checks"]
  Gate -- fails --> No["Bots cannot<br/>trade it"]
  Gate -- passes --> Bot["Bot sizes a<br/>put spread"]
  Bot --> Cap["Account<br/>risk cap"]
  Cap -- room left --> Broker["Simulator or<br/>Alpaca paper"]
  Broker --> Journal[("SQLite<br/>journal")]
  Journal ~~~ gap["&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;"]
  style gap fill:none,stroke:none
```

A backtest replays a strategy on past prices to see what it would have done. The gate asks five things of each one, in this order:

1. At least 30 trades.
2. A profit factor of 1.3 or more, meaning $1.30 won on winning trades for every $1 lost on losing ones.
3. A positive average result per trade.
4. A drawdown (the biggest fall from a high point) no deeper than 30%.
5. A total return of at least 0%.

Of the 173 runs, 29 stopped at the trade count and 141 at profit factor. The three that are left passed everything else too. They are one strategy, put credit spreads on QQQ, so that is the only one bots can trade. A put credit spread sells a put option below the current price and buys a cheaper one further down, which fixes the most it can lose when the trade opens.

Bots size each trade from the win rate and the size of wins against losses, with hard limits of 1% or 3% of the bot's budget per trade. A cap on the worst-case loss of all open spreads blocks new trades at 10% or 25% of the account.

The design decision I would defend is that the AI can explain and comment but never touches an order. It answers questions in Chat and adds a comment to Lab results, and in both places all the app takes from it is text to show you. It is given no tools, and the code that places orders does not call it. Arming a bot uses the fixed checks only. I did this because I can test a rule and replay it, and I cannot do that with a model's opinion.

Live trading is ruled out in the code too. The Alpaca address is fixed to the paper endpoint, a live key or live address stops the app at startup, and no setting changes that.

![A Lab run on a made-up symbol with its equity curve, results row and gate checks](docs/synthetic-run.png)

## Run it yourself

You need Node 22.13 or later and pnpm 10.

```sh
git clone https://github.com/atalayd/ai-trading-engine.git
cd ai-trading-engine
pnpm install
pnpm start
```

Then open http://localhost:8787. Set `COCKPIT_PORT` if that port is taken.

With no `.env` file the app opens in demo mode. The account, its $100,000, the three example bots and the 80 trading days already played are simulated, and prices for the symbols DEMO and DEMO/USD are random numbers from a fixed seed. Press "Run one simulated day" to play the next one. The 173 verdicts on the Overview are from my own research, not made up.

![The Overview tab in demo mode, with the simulated account and the five checks](docs/overview.png)

`pnpm typecheck`, `pnpm test` and `pnpm build` run the checks.

## Good to know

- A backtest is not a forecast. The included runs use past prices with estimated fees and slippage taken out.
- The 173 runs are not 173 separate ideas. They cover 10 symbols and 22 strategy setups, many of them combinations of each other.
- [`data/sample/backtests.json`](data/sample/backtests.json) holds verdicts, trade counts and drawdowns. Return figures are left out, so you cannot recompute three of the five checks from it.
- Only a bot set to Auto is backtested on its own symbol before it trades. A bot set to "This symbol" trades the symbol you give it.
- This is research and paper trading software, and nothing here is investment advice.

## More

[Setup and notes](docs/setup.md) covers real services, settings and where data is kept. The licence is MIT, see [LICENSE](LICENSE).
