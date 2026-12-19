// The research results that ship with the repo (data/sample/backtests.json).
// Plain JSON so anyone can read or replace it. Validated on load so a hand-edited
// file fails loudly instead of showing half a table.
// Verdicts only: the developer's return and money figures are not published, so
// apart from trade count and max drawdown a check carries only pass or fail.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const Measured = z.object({ value: z.number().nullable(), pass: z.boolean() }).strict();
const PassOnly = z.object({ pass: z.boolean() }).strict();

const Run = z.object({
  id: z.string().regex(/^run-\d{3}$/),
  strategy: z.string().min(1),
  assetClass: z.enum(["equity", "crypto", "option"]),
  symbol: z.string().min(1).max(16),
  interval: z.string().min(1),
  riskProfile: z.enum(["conservative", "aggressive"]).nullable(),
  period: z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  metrics: z.object({
    trades: z.number().int().nonnegative(),
    maxDrawdownPct: z.number().nullable(),
  }).strict(),
  checks: z.object({ trades: Measured, profitFactor: PassOnly, expectancy: PassOnly, maxDrawdown: Measured, totalReturn: PassOnly }).strict(),
  verdict: z.enum(["pass", "fail"]),
}).strict();

export const IncludedResultsSchema = z.object({
  about: z.string(),
  costs: z.string(),
  gate: z.object({
    minTrades: z.number(),
    minProfitFactor: z.number(),
    minExpectancyUsd: z.number(),
    maxDrawdownPct: z.number(),
    minTotalReturnPct: z.number(),
  }).strict(),
  runs: z.array(Run),
}).strict();

export type IncludedResults = z.infer<typeof IncludedResultsSchema>;
export type IncludedRun = IncludedResults["runs"][number];

const RELATIVE = join("data", "sample", "backtests.json");

/** Walk up from this module until the repo's data/sample folder is found. */
export function findIncludedResultsFile(start: string = dirname(fileURLToPath(import.meta.url))): string | null {
  let dir = resolve(start);
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, RELATIVE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadIncludedResults(file: string | null = findIncludedResultsFile()): IncludedResults | null {
  if (!file) return null;
  return IncludedResultsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}
