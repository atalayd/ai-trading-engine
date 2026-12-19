import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { findIncludedResultsFile, IncludedResultsSchema } from "../includedResults";
import { evaluatePromotionGate, DEFAULT_GATE } from "../../lib/engine/backtest/promotionGate";

const file = findIncludedResultsFile();
const raw: unknown = JSON.parse(readFileSync(file ?? "", "utf8"));

function allKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) { out.push(k); allKeys(v, out); }
  }
  return out;
}

function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

describe("bundled research results", () => {
  it("are found from the source tree and match the strict schema", () => {
    expect(file).toMatch(/data[\\/]sample[\\/]backtests\.json$/);
    expect(IncludedResultsSchema.safeParse(raw).success).toBe(true);
  });

  it("hold backtest fields only, nothing about an account", () => {
    const forbidden = /account|order|fill|position|balance|cash|equity|journal|key|secret|token|email|user|owner|chat|setting/i;
    expect(allKeys(raw).filter((k) => forbidden.test(k))).toEqual([]);
  });

  it("contain no ids, keys or contact details", () => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const key = /\b(PK|AK|sk-)[A-Za-z0-9]{10,}/;
    const email = /[\w.+-]+@[\w-]+\.[\w.]+/;
    const strings = allStrings(raw);
    expect(strings.filter((s) => uuid.test(s) || key.test(s) || email.test(s))).toEqual([]);
    const ids = IncludedResultsSchema.parse(raw).runs.map((r) => r.id);
    expect(ids.every((id) => /^run-\d{3}$/.test(id))).toBe(true);
  });

  it("label each verdict the way the promotion gate would", () => {
    const { gate, runs } = IncludedResultsSchema.parse(raw);
    expect(gate).toEqual(DEFAULT_GATE);
    for (const run of runs) {
      const c = run.checks;
      expect(c.trades.value, run.id).toBe(run.metrics.trades);
      expect(c.maxDrawdown.value, run.id).toBe(run.metrics.maxDrawdownPct);
      // Only these two measurements ship, so only their checks can be recomputed here.
      const recomputed = evaluatePromotionGate({
        tradeCount: run.metrics.trades, profitFactor: Number.POSITIVE_INFINITY, expectancyUsd: 1,
        maxDrawdownPct: run.metrics.maxDrawdownPct ?? Number.NaN, totalReturnPct: 0,
      }, DEFAULT_GATE);
      expect(c.trades.pass, run.id).toBe(!recomputed.reasons.some((r) => r.startsWith("too few trades")));
      expect(c.maxDrawdown.pass, run.id).toBe(!recomputed.reasons.some((r) => r.startsWith("max drawdown")));
      const all = c.trades.pass && c.profitFactor.pass && c.expectancy.pass && c.maxDrawdown.pass && c.totalReturn.pass;
      expect(all ? "pass" : "fail", run.id).toBe(run.verdict);
    }
  });

  // The developer's return and money figures are not published (owner decision, 2026-12-18).
  it("never carry return, profit factor, win rate, expectancy, Sharpe or money figures", () => {
    const removed = /^(returnPct|totalReturnPct|profitFactor|winRatePct|expectancyUsd|expectancy|sharpe|pnl|pnlUsd|equity|value)$/;
    const runs = (raw as { runs: { metrics: object; checks: Record<string, object> }[] }).runs;
    for (const run of runs) {
      expect(Object.keys(run.metrics).filter((k) => removed.test(k))).toEqual([]);
      for (const name of ["profitFactor", "expectancy", "totalReturn"]) {
        expect(Object.keys(run.checks[name] ?? {}), name).toEqual(["pass"]);
      }
    }
    const text = readFileSync(file ?? "", "utf8");
    expect(text).not.toMatch(/"(returnPct|totalReturnPct|winRatePct|expectancyUsd|sharpe)"/);
    expect(text).not.toMatch(/\$/);
  });
});
