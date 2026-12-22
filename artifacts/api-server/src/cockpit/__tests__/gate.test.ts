import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { loadIncludedResults, type IncludedRun } from "../includedResults";

type Logic = {
  KEYS: string[];
  failedChecks: (run: IncludedRun) => string[];
  stopAt: (run: IncludedRun) => number;
  summarize: (runs: IncludedRun[]) => { total: number; passed: number; stopped: number[]; alsoFailLater: number };
};

// The dashboard loads this file with a script tag, so run it the same way here.
runInThisContext(readFileSync(new URL("../../../public/gate-logic.js", import.meta.url), "utf8"));
const logic = (globalThis as unknown as { GateLogic: Logic }).GateLogic;

const included = loadIncludedResults()!;

function run(...failing: string[]): IncludedRun {
  const checks = Object.fromEntries(logic.KEYS.map((k) => [k, { pass: !failing.includes(k) }]));
  return { checks } as unknown as IncludedRun;
}

describe("the gate on the Overview tab", () => {
  it("stands its gates in the order trades, profit factor, average result, drawdown, total return", () => {
    expect(logic.KEYS).toEqual(["trades", "profitFactor", "expectancy", "maxDrawdown", "totalReturn"]);
    expect(logic.KEYS).toEqual(Object.keys(included.runs[0]!.checks));
  });

  it("stops a run at the first check it fails, even when it fails later ones too", () => {
    expect(logic.stopAt(run("trades", "maxDrawdown"))).toBe(0);
    expect(logic.stopAt(run("totalReturn", "expectancy"))).toBe(2);
    expect(logic.stopAt(run("totalReturn"))).toBe(4);
    expect(logic.failedChecks(run("totalReturn", "expectancy"))).toEqual(["expectancy", "totalReturn"]);
  });

  it("lets a run through only when all five pass", () => {
    expect(logic.stopAt(run())).toBe(logic.KEYS.length);
    for (const r of included.runs) expect(logic.stopAt(r) === logic.KEYS.length, r.id).toBe(r.verdict === "pass");
  });

  it("counts every run exactly once", () => {
    const sum = logic.summarize([run(), run("trades"), run("trades", "profitFactor"), run("maxDrawdown")]);
    expect(sum).toEqual({ total: 4, passed: 1, stopped: [2, 0, 0, 1, 0], alsoFailLater: 1 });
    const all = logic.summarize(included.runs);
    expect(all.passed + all.stopped.reduce((a, b) => a + b, 0)).toBe(all.total);
  });

  it("shows the bundled results as 3 passes out of 173", () => {
    const { total, passed, stopped } = logic.summarize(included.runs);
    expect({ total, passed, stopped }).toEqual({ total: 173, passed: 3, stopped: [29, 141, 0, 0, 0] });
  });
});
