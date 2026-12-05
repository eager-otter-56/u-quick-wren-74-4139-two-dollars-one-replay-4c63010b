# Two Dollars, One Replay — Hybrid Sniper + Momentum Bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/eager-otter-56/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/eager-otter-56/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the make.fun pump.fun replay competition
`u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` (10 SOL paper capital, 5 open
positions, 6h unseen final window).

## Strategy

Hybrid sniper + momentum filter, written from scratch in `strategy.ts` (`main.ts` is a
thin runner; the protocol shim is vendored byte-for-byte in `vendor/makefun-bot.ts`):

- **Entry — early and strict.** A coin is watched from its `CreateEvent` and may be
  bought only within 5 slots of creation, once its real SOL reserve is at least 0.5 SOL
  (so the 1%-of-reserve size cap allows a real order), the creator has not sold, the
  creator's launch buy is under 2.5 SOL, at least 5 distinct non-creator buyers have
  traded, and the price is already **+70% over its first trade** — the strongest early
  momentum signal the dev window showed. One buy per coin, sized to the size cap
  (stake target 0.40 SOL, chosen by stress-median over the 0.70 SOL variant; the cap
  binds first on most dev trades).
- **Exits — fast.** Sell whole on take-profit +15% vs cost, stop-loss −12%, a 300-slot
  (~2 min) hold cap, or a trailing stop armed at +5% with a 10% pullback.
- **Guardrail pacing.** If coins traded lag the pace toward 30 distinct coins in the
  first 6 hours, the momentum filter drops to a weak +15% run-up threshold (rug guards
  stay) until the run is back on pace — the 20-coin minimum is a hard gate.

Fully deterministic: no clock, no randomness, no I/O; decisions are pure functions of
the batches, so two executions produce byte-identical action logs.

## Measured on the dev window (frozen 24h sample, 2026-11-02→03)

Local sim (`tools/sim.ts` port of the kit engine; `grade-local` is authoritative):

| Check | Result |
| --- | --- |
| Net PnL, full dev window | **+0.7477 SOL** (73 coins, 41/73 wins, max DD 3.2%) |
| 4× non-overlapping 6h blocks | +0.025 / +0.240 / +0.400 / −0.037 SOL (3 of 4 positive) |
| Top-3-coin share of gains | 22% |
| Stress (20 rebuilt copies) | median −0.02, p10 −1.17, p90 +0.26 SOL; 11/20 lost money |
| Guardrails | 26–28 distinct mints per 6h block (≥20), max DD ≤ 3% (≤50%) |

Reference baselines on the same window: momentum pilot −9.39 SOL, reversion pilot
−4.02 SOL, sniper pilot −0.49 SOL, equal-weight −0.02 SOL (5 coins — its slots never
recycle). Dev scores are practice only; the final window is unseen.

## Layout

- `main.ts` — entrypoint (`node /bot/main.ts`)
- `strategy.ts` — the strategy (own code)
- `vendor/makefun-bot.ts` — kit SDK shim, byte-identical copy
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file
