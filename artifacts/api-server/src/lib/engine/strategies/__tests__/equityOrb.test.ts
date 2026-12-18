import { describe, it, expect } from "vitest";
import { equityOrb } from "../equityOrb";
import type { Bar, StrategyPosition } from "../types";

const b = (t: string, o: number, h: number, l: number, c: number, v = 1000): Bar => ({ t, o, h, l, c, v });

// One day, 5-min bars. Opening range (3 bars) = low 99 / high 102. Breakout at 09:50.
const day = [
  b("2024-06-03 09:35:00", 100, 101, 99, 100),
  b("2024-06-03 09:40:00", 100, 101.5, 99.5, 101),
  b("2024-06-03 09:45:00", 101, 102, 100, 101.5),
  b("2024-06-03 09:50:00", 101.5, 103, 101, 102.5), // close 102.5 > OR high 102 → breakout
  b("2024-06-03 09:55:00", 102.5, 103.5, 102, 103),
];

describe("equityOrb", () => {
  const orb = equityOrb({ openingBars: 3, targetR: 2, volMult: 1, entryCutoff: "14:30", exitTime: "15:55" });

  it("holds while the opening range is forming", () => {
    expect(orb.evaluate({ bars: day, i: 1, position: null }).action).toBe("hold");
    expect(orb.evaluate({ bars: day, i: 2, position: null }).reason).toBe("forming_opening_range");
  });

  it("enters long on the first breakout with range-low stop and R-multiple target", () => {
    const sig = orb.evaluate({ bars: day, i: 3, position: null });
    expect(sig.action).toBe("enter_long");
    expect(sig.stopPrice).toBe(99); // opening-range low
    expect(sig.targetPrice).toBeCloseTo(102.5 + (102.5 - 99) * 2, 6); // entry + stopDist × R
    expect(sig.rr).toBe(2);
  });

  it("does not re-enter once the day's breakout already occurred", () => {
    // i=4 is after the 09:50 breakout bar → no second entry.
    expect(orb.evaluate({ bars: day, i: 4, position: null }).reason).toBe("breakout_already_occurred");
  });

  it("exits at the stop, the target, and the EOD time", () => {
    const pos: StrategyPosition = { side: "long", entryPrice: 102.5, entryIndex: 3, stopPrice: 99, targetPrice: 109.5 };
    expect(orb.evaluate({ bars: [...day, b("2024-06-03 10:00:00", 102, 103, 98, 100)], i: 5, position: pos }).reason).toBe("stop");
    expect(orb.evaluate({ bars: [...day, b("2024-06-03 10:00:00", 103, 110, 103, 109)], i: 5, position: pos }).reason).toBe("target");
    expect(orb.evaluate({ bars: [...day, b("2024-06-03 15:55:00", 104, 104, 103, 103.5)], i: 5, position: pos }).reason).toBe("time_stop");
  });
});
