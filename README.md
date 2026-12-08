[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Mastomy2/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Mastomy2/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Ridge Runner — Pump.fun 6H Paper Bot Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — no real funds
are ever traded.

## Idea

Only ~3% of pump.fun coins ever complete their bonding curve, but a completed
coin ends ~14.7x its creation price — and launches that pull in >=20 SOL of
buys in their first 10 slots complete 33% of the time (avg max run-up 8x),
against 3% overall. This bot watches every launch's opening tape and buys
only the hot ones, early, before the move is over. The stake is small
(0.1 SOL) and the exits are tight (15% trail, 12% stop, 50% take-profit,
30-slot max hold): on this data every order fills 2 slots after it is
decided, and that latency costs ~8% on entries and ~8% on exits, which turns
loose, large-stake riding negative — small stakes with quick exits keep the
latency tax small next to the winners it catches. A cash reserve is always
kept so every open position can pay its exit transaction fee.

## Layout

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the strategy (pure function of the batches the harness sends;
  no clock, no randomness, no I/O, so the two graded executions match).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
