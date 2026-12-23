import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../../lib/storage/sqliteStore";
import { SettingsStore } from "../../lib/storage/settingsStore";
import { loadSimulatedBroker, seedDemoIfEmpty } from "../../lib/demo/demoMode";
import { createCockpitApp } from "../app";
import { loadIncludedResults } from "../includedResults";

const TOKEN = "test-token-0123456789";
const BANNER = "Demo mode: simulated account, sample data";
const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../public");

let server: Server;
let base: string;
let store: Store;

type Json = Record<string, unknown>;

async function call(path: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<{ status: number; body: Json }> {
  const headers: Record<string, string> = {};
  if (opts.token !== null) headers["x-cockpit-token"] = opts.token ?? TOKEN;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: (await res.json()) as Json };
}

beforeAll(async () => {
  store = new Store(":memory:");
  const settings = new SettingsStore((store as unknown as { db: DatabaseSync }).db);
  const sim = loadSimulatedBroker(store, new Date("2026-03-02T15:00:00Z"));
  await seedDemoIfEmpty(store, sim);
  const app = createCockpitApp({
    mode: "demo", store, settings, broker: sim, sim, connectionNote: BANNER,
    token: TOKEN, publicDir, included: loadIncludedResults(), env: {},
  });
  await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Demo mode must work offline. Anything that tries the network from here on fails the test.
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(base)) throw new Error(`Demo mode tried to reach ${url}`);
    return realFetch(input, init);
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((done) => server.close(() => done()));
});

describe("cockpit in demo mode", () => {
  it("serves the page with the token and the demo banner", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain(`content="${TOKEN}"`);
    expect(html).not.toContain("__COCKPIT_TOKEN__");
    expect(html).toContain("AI Trading Engine");
    expect(html).toContain(BANNER);
  });

  it("reports a connected simulated account with the seeded bots", async () => {
    const { body } = await call("/api/status");
    expect(body["mode"]).toBe("demo");
    expect(body["connected"]).toBe(true);
    expect(body["connectionNote"]).toBe(BANNER);
    expect(body["botCount"]).toBe(3);
    expect(body["dataConfigured"]).toBe(false);
    expect(body["simDate"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof body["equity"]).toBe("number");
  });

  it("refuses changes without the token or from another host", async () => {
    expect((await call("/api/bots/kill", { method: "POST", token: null })).status).toBe(401);
    expect((await call("/api/bots/kill", { method: "POST", token: "wrong-token-012345678" })).status).toBe(401);
    // fetch will not send a custom Host header, so use node:http for the rebinding case.
    const status = await new Promise<number | undefined>((done, fail) => {
      request(base + "/api/status", { headers: { host: "evil.example" } }, (res) => { res.resume(); done(res.statusCode); }).on("error", fail).end();
    });
    expect(status).toBe(403);
  });

  it("creates, edits, starts and deletes a bot on the synthetic symbol only", async () => {
    const real = await call("/api/bots", { method: "POST", body: { name: "Real", symbol: "SPY", stakeUsd: 5000 } });
    expect(real.status).toBe(400);

    const created = await call("/api/bots", { method: "POST", body: { name: "Test bot", symbol: "demo", stakeUsd: 5000 } });
    expect(created.status).toBe(200);
    const id = String(created.body["id"]);
    expect(created.body["symbol"]).toBe("DEMO");
    expect(created.body["enabled"]).toBe(0);

    const patched = await call(`/api/bots/${id}`, { method: "PATCH", body: { stakeUsd: 7500, riskProfile: "aggressive" } });
    expect(patched.body["stakeUsd"]).toBe(7500);
    expect(patched.body["riskProfile"]).toBe("aggressive");

    const toggled = await call(`/api/bots/${id}/toggle`, { method: "POST" });
    expect(toggled.body["enabled"]).toBe(1);

    expect((await call(`/api/bots/${id}`, { method: "DELETE" })).body["ok"]).toBe(true);
    expect((await call("/api/bots")).body).not.toContainEqual(expect.objectContaining({ id }));
  });

  it("moves the simulated clock forward one trading day per run", async () => {
    const before = String((await call("/api/status")).body["simDate"]);
    const run = await call("/api/bots/cycle-all", { method: "POST" });
    const after = String((await call("/api/status")).body["simDate"]);
    expect(after > before).toBe(true);
    expect(run.body["date"]).toBe(after);
  });

  it("pauses every bot with the kill switch and counts only the ones it turned off", async () => {
    const before = (await call("/api/bots")).body as unknown as { enabled: number }[];
    const running = before.filter((b) => b.enabled === 1).length;
    expect(running).toBeGreaterThan(0);
    expect(running).toBeLessThan(before.length);
    const { body } = await call("/api/bots/kill", { method: "POST" });
    expect(body["ok"]).toBe(true);
    expect(body["disabled"]).toBe(running);
    const bots = (await call("/api/bots")).body as unknown as { enabled: number }[];
    expect(bots.every((b) => b.enabled === 0)).toBe(true);
    expect((await call("/api/bots/kill", { method: "POST" })).body["disabled"]).toBe(0);
  });

  it("answers chat with a labelled demo reply when no AI key is set", async () => {
    const { body } = await call("/api/chat", { method: "POST", body: { messages: [{ role: "user", content: "What does the gate check?" }] } });
    expect(body["demo"]).toBe(true);
    expect(String(body["content"])).toMatch(/profit factor/i);
  });

  it("treats cancel-all as a no-op on the simulated account", async () => {
    const { status, body } = await call("/api/orders/cancel-all", { method: "POST" });
    expect(status).toBe(200);
    expect(String(body["detail"])).toMatch(/nothing to cancel/);
  });

  it("never stores broker keys through Settings", async () => {
    const { status, body } = await call("/api/settings", { method: "POST", body: { APCA_API_KEY_ID: "PKFAKE", alpacaSecret: "x" } });
    expect(status).toBe(400);
    expect(String(body["error"])).toMatch(/\.env/);
  });

  it("does not switch the AI on when Settings is saved with nothing filled in", async () => {
    const before = await call("/api/settings");
    expect(before.body["customBaseUrl"]).toBe("");
    const saved = await call("/api/settings", { method: "POST", body: { mimoBaseUrl: "", mimoModel: "", customBaseUrl: "", customModel: "" } });
    expect(saved.status).toBe(200);
    const { body } = await call("/api/status");
    expect(body["aiConfigured"]).toBe(false);
    expect(body["aiProviders"]).toEqual([]);
    const chat = await call("/api/chat", { method: "POST", body: { messages: [{ role: "user", content: "What is demo mode?" }], provider: "custom" } });
    expect(chat.status).toBe(200);
    expect(chat.body["demo"]).toBe(true);
  });

  it("counts a local model as set up only once its address is saved, and clears it again", async () => {
    await call("/api/settings", { method: "POST", body: { customBaseUrl: "http://localhost:1234/v1" } });
    expect((await call("/api/status")).body["aiProviders"]).toEqual(["custom"]);
    await call("/api/settings", { method: "POST", body: { customBaseUrl: "" } });
    expect((await call("/api/status")).body["aiProviders"]).toEqual([]);
  });

  it("explains bot form mistakes in plain sentences", async () => {
    const { status, body } = await call("/api/bots", { method: "POST", body: { name: " ", symbol: "DEMO", stakeUsd: 0 } });
    expect(status).toBe(400);
    expect(body["error"]).toBe("Give the bot a name. The budget has to be at least $100.");
    const [first] = (await call("/api/bots")).body as unknown as { id: string }[];
    const edit = await call(`/api/bots/${first!.id}`, { method: "PATCH", body: { stakeUsd: 50 } });
    expect(edit.status).toBe(400);
    expect(edit.body["error"]).toBe("The budget has to be at least $100.");
  });

  it("serves the included research results", async () => {
    const { body } = await call("/api/included");
    expect(Array.isArray(body["runs"])).toBe(true);
    expect((body["runs"] as unknown[]).length).toBeGreaterThan(0);
  });

  it("runs the Lab on synthetic data and refuses real symbols without a data key", async () => {
    const real = await call("/api/backtest", { method: "POST", body: { assetClass: "option", symbols: ["SPY"], strategies: ["vol_premium"], startISO: "2025-06-01T00:00:00.000Z", endISO: "2026-02-27T23:59:59.000Z", interval: "1day" } });
    expect(real.status).toBe(400);

    const started = await call("/api/backtest", { method: "POST", body: { assetClass: "option", symbols: ["DEMO"], strategies: ["vol_premium"], startISO: "2025-06-01T00:00:00.000Z", endISO: "2026-02-27T23:59:59.000Z", interval: "1day", judgeMode: "both" } });
    expect(started.status).toBe(200);
    expect(started.body["synthetic"]).toBe(true);

    let job: Json = {};
    for (let i = 0; i < 100 && job["state"] !== "done" && job["state"] !== "error"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      job = (await call(`/api/backtest/${String(started.body["jobId"])}`)).body;
    }
    expect(job["state"]).toBe("done");
    const result = job["result"] as { synthetic: boolean; gate: { minTrades: number }; results: { symbol: string; strategy: string }[]; aiSuggestion: { source: string }; warnings: string[] };
    // No AI key: the gate summary stands in for the AI comment, and no AI call is tried.
    expect(result.aiSuggestion.source).toBe("fallback");
    expect(result.warnings.join(" ")).not.toMatch(/AI judge/);
    expect(result.synthetic).toBe(true);
    expect(result.gate.minTrades).toBe(30);
    expect(result.results).toEqual([expect.objectContaining({ symbol: "DEMO", strategy: "vol_premium", gateInput: expect.objectContaining({ tradeCount: expect.any(Number) }) })]);
  });
});
