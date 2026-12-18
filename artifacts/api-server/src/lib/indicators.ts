export function sma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

export function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
  }
  return prev;
}

export function rsi(values: number[], period = 14): number | null {
  if (values.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i]! - values[i - 1]!;
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i]! - values[i - 1]!;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function macd(values: number[]): { macd: number; signal: number | null; histogram: number | null } | null {
  if (values.length < 26) return null;

  const fastK = 2 / (12 + 1);
  const slowK = 2 / (26 + 1);
  const signalK = 2 / (9 + 1);

  // Seed fast EMA from SMA of first 12 values, then advance to index 25 to align with slow start.
  let fastEma = values.slice(0, 12).reduce((a, b) => a + b, 0) / 12;
  for (let i = 12; i < 26; i++) fastEma = values[i]! * fastK + fastEma * (1 - fastK);

  // Seed slow EMA from SMA of first 26 values.
  let slowEma = values.slice(0, 26).reduce((a, b) => a + b, 0) / 26;

  // Build MACD line series from bar 26 onward.
  const macdSeries: number[] = [fastEma - slowEma];
  for (let i = 26; i < values.length; i++) {
    fastEma = values[i]! * fastK + fastEma * (1 - fastK);
    slowEma = values[i]! * slowK + slowEma * (1 - slowK);
    macdSeries.push(fastEma - slowEma);
  }

  const currentMacd = macdSeries[macdSeries.length - 1]!;

  if (macdSeries.length < 9) return { macd: currentMacd, signal: null, histogram: null };

  // Signal line: 9-period EMA of the MACD series.
  let signalEma = macdSeries.slice(0, 9).reduce((a, b) => a + b, 0) / 9;
  for (let i = 9; i < macdSeries.length; i++) {
    signalEma = macdSeries[i]! * signalK + signalEma * (1 - signalK);
  }

  return { macd: currentMacd, signal: signalEma, histogram: currentMacd - signalEma };
}

/** Volume-weighted average price. bars must include volume (v > 0). */
export function vwap(bars: { h: number; l: number; c: number; v: number }[]): number | null {
  if (bars.length === 0) return null;
  let totalPV = 0;
  let totalV = 0;
  for (const b of bars) {
    const typicalPrice = (b.h + b.l + b.c) / 3;
    totalPV += typicalPrice * b.v;
    totalV += b.v;
  }
  return totalV > 0 ? totalPV / totalV : null;
}

/** Average True Range over `period` bars. */
export function atr(bars: { h: number; l: number; c: number }[], period = 14): number | null {
  if (bars.length < period + 1) return null;
  const trues: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1]!.c;
    const h = bars[i]!.h;
    const l = bars[i]!.l;
    trues.push(Math.max(h - l, Math.abs(h - prev), Math.abs(l - prev)));
  }
  if (trues.length < period) return null;
  let avg = trues.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trues.length; i++) {
    avg = (avg * (period - 1) + trues[i]!) / period;
  }
  return avg;
}

export function pctChange(arr: number[], lookback: number): number | null {
  if (arr.length < lookback + 1) return null;
  const first = arr[arr.length - 1 - lookback]!;
  const last = arr[arr.length - 1]!;
  if (first === 0) return null;
  return ((last - first) / first) * 100;
}

export interface IndicatorSnapshot {
  symbol: string;
  price: number | null;
  sma20: number | null;
  sma50: number | null;
  ema12: number | null;
  rsi14: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  vwap: number | null;
  atr14: number | null;
  openingRangeHigh: number | null;
  openingRangeLow: number | null;
  pctChange1d: number | null;
  pctChange5d: number | null;
  bars: { t: string; o: number; h: number; l: number; c: number; v: number }[];
}
