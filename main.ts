// TIDE & RIPPLE — entrypoint for the btc-race-4h-20261201-1000 make.fun bounty.
// Speaks agent-fun/bars-replay/v1 through the vendored shim; all strategy logic lives in
// strategy.ts (regime-filtered vol-scaled core, dip-scalp lots, pace-keeper). Deterministic:
// no clock, no environment, no randomness — the same bars always give the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import { createStrategy } from './strategy.ts';

await runBars(createStrategy());
