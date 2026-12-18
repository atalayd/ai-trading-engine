import { describe, it, expect } from "vitest";
import { Store, type BotRow } from "../sqliteStore";

const bot = (over: Partial<BotRow> = {}): BotRow => ({
  id: "b1", name: "X", assetClass: "option", strategy: "vol_premium", mode: "auto",
  symbol: "SPY", stakeUsd: 5000, enabled: 1, createdAt: new Date().toISOString(), ...over,
});

describe("bots auto-mode storage", () => {
  it("migrates the auto-mode columns and defaults riskProfile to conservative", () => {
    const s = new Store(":memory:");
    s.upsertBot(bot());
    const b = s.getBot("b1")!;
    expect(b.riskProfile).toBe("conservative");
    expect(b.armState).toBe("unarmed");
    expect(b.liveEnabled).toBe(0);
    s.close();
  });

  it("upsert updates base fields but PRESERVES arm/live state (no REPLACE clobber)", () => {
    const s = new Store(":memory:");
    s.upsertBot(bot());
    s.setBotArm("b1", "armed", "vol_premium", "{}");
    s.setBotLiveEnabled("b1", true);
    s.upsertBot(bot({ name: "X2", symbol: "QQQ", stakeUsd: 6000 })); // an edit
    const b = s.getBot("b1")!;
    expect(b.symbol).toBe("QQQ"); // base field updated
    expect(b.armState).toBe("armed"); // preserved
    expect(b.armedStrategy).toBe("vol_premium"); // preserved
    expect(b.liveEnabled).toBe(1); // preserved
    s.close();
  });

  it("records run health: increments the error streak, clears it on success", () => {
    const s = new Store(":memory:");
    s.upsertBot(bot());
    s.recordBotRun("b1", "error: a");
    s.recordBotRun("b1", "error: b");
    expect(s.getBot("b1")!.consecutiveErrors).toBe(2);
    s.recordBotRun("b1", null);
    expect(s.getBot("b1")!.consecutiveErrors).toBe(0);
    expect(s.getBot("b1")!.lastError).toBeNull();
    s.close();
  });

  it("honors an explicit aggressive riskProfile on create", () => {
    const s = new Store(":memory:");
    s.upsertBot(bot({ riskProfile: "aggressive" }));
    expect(s.getBot("b1")!.riskProfile).toBe("aggressive");
    s.close();
  });
});
