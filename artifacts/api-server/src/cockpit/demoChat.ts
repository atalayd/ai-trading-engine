// Fixed answers for the Chat tab when no AI key is set. They explain how the
// engine works and never comment on markets or say what to buy.
import { DEFAULT_GATE } from "../lib/engine/backtest/promotionGate.js";

type Topic = { match: RegExp; answer: string };

const g = DEFAULT_GATE;

const TOPICS: Topic[] = [
  {
    match: /\b(gate|pass|fail|promot)/i,
    answer: `A strategy passes the promotion gate only if its full backtest has at least ${g.minTrades} trades, a profit factor of ${g.minProfitFactor} or more, a positive average result per trade, a drawdown no deeper than ${g.maxDrawdownPct}% and a total return of at least ${g.minTotalReturnPct}%. Missing any one of those is a fail, and a bot cannot trade a strategy that failed.`,
  },
  {
    match: /\b(verdict|strong|stale|recent only|decay|weak|window)/i,
    answer: "The verdict looks at the same backtest cut into recent windows. Strong means the full run passes and the last one and three months are healthy. Decaying means the full run passes but the last one or three months lost money or failed their own checks. Recent only means the full run fails but a recent window with trades in it passes, so it may only be working lately. Weak means the full run fails and no recent window with trades passes. Only strong strategies can be armed.",
  },
  {
    match: /\b(risk|governor|cap|budget|stake|size|sizing)/i,
    answer: "Each bot sizes trades against its own budget, using a fraction of the Kelly bet and a hard cap per trade. Above the bots sits the governor. It adds up the worst-case loss of every open spread on the account and blocks new trades once that total reaches the cap: 10% of account equity for conservative bots and 25% for aggressive ones.",
  },
  {
    match: /\b(arm|auto)/i,
    answer: "An auto bot starts unarmed. Arming runs the Backtest Lab over two years of data for the bot's symbol. The bot keeps the best strategy only if it passes the gate, gets a strong verdict and at least 80% of the Monte-Carlo resamples finish above water. If nothing qualifies, the bot stays off.",
  },
  {
    match: /\b(demo|synthetic|fake|simulat|real|paper|alpaca|key)/i,
    answer: "This is demo mode. The account is simulated, prices come from a made-up market with two symbols (DEMO and DEMO/USD) and nothing leaves this computer. To use your own Alpaca paper account, put the paper keys in .env and restart. Live trading is not supported at all.",
  },
  {
    match: /\b(spread|put|option|vol|premium|strategy|how)/i,
    answer: "The bots that can trade sell put credit spreads. A spread sells one put below the current price and buys a cheaper one further down, so the most it can lose is the distance between the two strikes minus the credit. A position closes when it has kept half the credit, when the loss reaches twice the credit, or 21 days before expiry.",
  },
];

export function demoChatReply(question: string, state: { bots: number; equity: number | null }): string {
  const topic = TOPICS.find((t) => t.match.test(question));
  if (topic) return topic.answer;
  const equity = state.equity == null ? "no equity history yet" : `equity of $${Math.round(state.equity).toLocaleString("en-US")}`;
  return `Right now there are ${state.bots} bots and ${equity}. Without an AI key I can only give fixed explanations: the promotion gate, verdicts, risk limits, arming, the options strategy and demo mode. Ask about one of those, or add a key in Settings to talk to a real model.`;
}
