import { describe, it, expect } from "vitest";
import { cryptoMeanReversion } from "../cryptoMeanReversion";
import type { Bar } from "../types";

function risingThenDip(): Bar[] {
  const bars: Bar[] = [];
  let n = 0;
  for (let i = 0; i < 210; i++) {
    const p = 100 + i * 0.1; // gentle uptrend 100 → ~121
    bars.push({ t: new Date(Date.UTC(2026, 0, 1, 0, n++ * 15)).toISOString(), o: p, h: p + 0.3, l: p - 0.3, c: p, v: 1000 });
  }
  let p = 121;
  for (let i = 0; i < 12; i++) {
    p -= 0.7; // sharp pullback into oversold, stays above the long EMA
    bars.push({ t: new Date(Date.UTC(2026, 0, 4, 0, n++ * 15)).toISOString(), o: p + 0.7, h: p + 0.7, l: p - 0.3, c: p, v: 1500 });
  }
  return bars;
}

describe("cryptoMeanReversion", () => {
  it("enters on an oversold dip within an up-trend", () => {
    const bars = risingThenDip();
    const strat = cryptoMeanReversion();
    let entered = false;
    for (let i = bars.length - 12; i < bars.length; i++) {
      if (strat.evaluate({ bars, i, position: null }).action === "enter_long") {
        entered = true;
        break;
      }
    }
    expect(entered).toBe(true);
  });

  it("does not enter during a steady up-trend (not oversold)", () => {
    const bars = risingThenDip().slice(0, 209); // before the dip
    expect(cryptoMeanReversion().evaluate({ bars, i: bars.length - 1, position: null }).action).toBe("hold");
  });

  const position = { side: "long" as const, entryPrice: 100, entryIndex: 0, stopPrice: 98, targetPrice: 102 };

  it("exits on stop / target / time-stop", () => {
    const base: Bar[] = Array.from({ length: 5 }, (_, i) => ({ t: `${i}`, o: 100, h: 100.2, l: 99.8, c: 100, v: 1 }));
    const stop = [...base];
    stop[2] = { ...stop[2]!, l: 97 };
    expect(cryptoMeanReversion().evaluate({ bars: stop, i: 2, position }).reason).toBe("stop");
    const tgt = [...base];
    tgt[2] = { ...tgt[2]!, h: 103 };
    expect(cryptoMeanReversion().evaluate({ bars: tgt, i: 2, position }).reason).toBe("target");
    const time: Bar[] = Array.from({ length: 30 }, (_, i) => ({ t: `${i}`, o: 100, h: 100.2, l: 99.8, c: 100, v: 1 }));
    expect(cryptoMeanReversion().evaluate({ bars: time, i: 20, position }).reason).toBe("time_stop");
  });
});
