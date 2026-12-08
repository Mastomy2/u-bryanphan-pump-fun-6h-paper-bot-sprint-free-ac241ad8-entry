// Ridge Runner: a hot-launch paper bot for the pump.fun 6H sprint.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// The bot trades only paper money on the harness replay: it buys hot launches
// (launches pulling >=20 SOL of buys in their first 15 slots), stakes 0.1 SOL
// per coin, and exits on a 15% trail, a 12% stop, a 50% take-profit or a
// 30-slot max hold. No real funds are ever touched.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
