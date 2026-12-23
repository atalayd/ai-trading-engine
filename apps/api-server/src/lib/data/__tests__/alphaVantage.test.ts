import { describe, it, expect } from "vitest";
import {
  parseTimeSeries,
  parseOptions,
  parseNews,
  aggregateTickerSentiment,
  parseEarningsCsv,
  hasEarningsWithin,
} from "../alphaVantage";

describe("parseTimeSeries", () => {
  it("parses intraday bars ascending (raw close)", () => {
    const json = {
      "Time Series (5min)": {
        "2026-06-04 19:55:00": { "1. open": "100.0", "2. high": "101.0", "3. low": "99.5", "4. close": "100.5", "5. volume": "1200" },
        "2026-06-04 19:50:00": { "1. open": "99.0", "2. high": "100.2", "3. low": "98.9", "4. close": "100.0", "5. volume": "900" },
      },
    };
    const bars = parseTimeSeries(json, "Time Series (5min)");
    expect(bars).toHaveLength(2);
    expect(bars[0]!.t < bars[1]!.t).toBe(true); // ascending
    expect(bars[1]!.c).toBe(100.5);
    expect(bars[1]!.v).toBe(1200);
  });

  it("uses adjusted close + volume for daily-adjusted", () => {
    const json = {
      "Time Series (Daily)": {
        "2026-06-04": { "1. open": "100", "2. high": "102", "3. low": "99", "4. close": "101", "5. adjusted close": "50.5", "6. volume": "5000" },
      },
    };
    const bars = parseTimeSeries(json, "Time Series (Daily)", true);
    expect(bars[0]!.c).toBe(50.5); // adjusted
    expect(bars[0]!.v).toBe(5000);
  });
});

describe("parseOptions", () => {
  it("parses contracts with greeks and IV", () => {
    const json = {
      data: [
        { contractID: "AAPL260717C00150000", symbol: "AAPL", expiration: "2026-07-17", strike: "150", type: "call", last: "5.2", mark: "5.25", bid: "5.1", ask: "5.4", volume: "120", open_interest: "3400", implied_volatility: "0.27", delta: "0.42", gamma: "0.03", theta: "-0.05", vega: "0.12", rho: "0.02", date: "2026-06-03" },
      ],
    };
    const [c] = parseOptions(json);
    expect(c!.type).toBe("call");
    expect(c!.strike).toBe(150);
    expect(c!.delta).toBe(0.42);
    expect(c!.impliedVolatility).toBe(0.27);
    expect(c!.openInterest).toBe(3400);
  });

  it("returns [] for missing data", () => {
    expect(parseOptions({})).toEqual([]);
    expect(parseOptions(null)).toEqual([]);
  });
});

describe("parseNews + aggregateTickerSentiment", () => {
  const json = {
    feed: [
      {
        title: "NVDA pops on AI demand", url: "u1", time_published: "20260604T120000", summary: "...",
        overall_sentiment_score: "0.4", overall_sentiment_label: "Bullish",
        ticker_sentiment: [{ ticker: "NVDA", relevance_score: "0.9", ticker_sentiment_score: "0.5", ticker_sentiment_label: "Bullish" }],
      },
      {
        title: "Markets mixed", url: "u2", time_published: "20260604T110000", summary: "...",
        overall_sentiment_score: "0.0", overall_sentiment_label: "Neutral",
        ticker_sentiment: [{ ticker: "NVDA", relevance_score: "0.1", ticker_sentiment_score: "-0.1", ticker_sentiment_label: "Neutral" }],
      },
    ],
  };

  it("parses the feed", () => {
    const news = parseNews(json);
    expect(news).toHaveLength(2);
    expect(news[0]!.tickerSentiment[0]!.ticker).toBe("NVDA");
  });

  it("relevance-weights the per-ticker sentiment", () => {
    const agg = aggregateTickerSentiment(parseNews(json), "NVDA");
    // (0.5*0.9 + -0.1*0.1) / (0.9+0.1) = (0.45 - 0.01)/1.0 = 0.44
    expect(agg!.score).toBeCloseTo(0.44, 6);
    expect(agg!.articles).toBe(2);
  });

  it("returns null when the ticker is absent", () => {
    expect(aggregateTickerSentiment(parseNews(json), "TSLA")).toBeNull();
  });
});

describe("parseEarningsCsv + hasEarningsWithin", () => {
  const csv = "symbol,name,reportDate,fiscalDateEnding,estimate,currency\nAAPL,Apple Inc,2026-06-10,2026-06-30,1.5,USD\nMSFT,Microsoft,2026-09-01,2026-09-30,2.9,USD";

  it("parses rows", () => {
    const e = parseEarningsCsv(csv);
    expect(e).toHaveLength(2);
    expect(e[0]!.symbol).toBe("AAPL");
    expect(e[0]!.estimate).toBe(1.5);
  });

  it("flags an earnings event inside the window (the premium-selling veto)", () => {
    const now = new Date("2026-06-04T00:00:00Z");
    const events = parseEarningsCsv(csv);
    expect(hasEarningsWithin(events, "AAPL", 10, now)).toBe(true); // reports 2026-06-10
    expect(hasEarningsWithin(events, "AAPL", 3, now)).toBe(false); // outside 3 days
    expect(hasEarningsWithin(events, "MSFT", 10, now)).toBe(false); // far away
  });
});
