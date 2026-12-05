// Two Dollars, One Replay: hybrid sniper + momentum-filter bot (pumpfun-replay/v2).
// The strategy lives in strategy.ts; the protocol shim is vendored byte for byte in vendor/.
// Run by the grader as `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
