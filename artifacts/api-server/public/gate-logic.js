"use strict";
// Which gate stops each included run, and the counts shown on the Overview tab.
// Kept apart from the drawing code so the tests can run it without a browser.

globalThis.GateLogic = (() => {
  // The order the gates stand in, and the order the Lab lists the checks in.
  const KEYS = ["trades", "profitFactor", "expectancy", "maxDrawdown", "totalReturn"];

  const failedChecks = (run) => KEYS.filter((k) => !run.checks[k].pass);

  /** Index of the first gate the run fails, or KEYS.length when it passes them all. */
  const stopAt = (run) => {
    const i = KEYS.findIndex((k) => !run.checks[k].pass);
    return i === -1 ? KEYS.length : i;
  };

  const summarize = (runs) => {
    const stopped = KEYS.map((_, i) => runs.filter((r) => stopAt(r) === i).length);
    return {
      total: runs.length,
      passed: runs.filter((r) => stopAt(r) === KEYS.length).length,
      stopped,
      alsoFailLater: runs.filter((r) => failedChecks(r).length > 1).length,
    };
  };

  return { KEYS, failedChecks, stopAt, summarize };
})();
