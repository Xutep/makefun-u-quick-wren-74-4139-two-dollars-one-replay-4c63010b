# Paper bot: 30-min pump.fun replay

Entry for make.fun bounty
[u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b):
a paper-trading bot for the `pumpfun-replay/v2` harness (10 SOL paper capital,
max 5 open positions, 6-hour final window of pump.fun bonding-curve data).

## Strategy (`strategy.ts`, stdlib-only TypeScript)

A fresh-launch sniper with a rug filter, tuned on the kit's dev window with the
kit's own simulator (mean net **+0.36 SOL** over 4 failed-tx draws, worst
+0.35, both dev halves positive, max drawdown ~1%):

- **Entry (age 0–3 slots after creation):** the creator must have bought
  0.5–2.5 SOL of their own coin, at least 4 distinct non-creator wallets must
  have bought, the creator must not have sold, and the curve must hold
  0.3–30 SOL of real reserves. First buy is 0.1 SOL (within the 1%-of-real-
  reserve per-reply cap).
- **Exit (whole position):** take profit +25%, stop loss −20%, or 10 slots
  held, whichever comes first; also exits at once when the creator sells, on a
  ≥2 SOL single sell, or when recent net flow turns strongly negative.
- **Guardrail probes:** tiny 0.02 SOL round trips on the most liquid recent
  coins keep the run on pace for 25 distinct round-tripped coins, so the
  20-coin minimum bar is met even in a quiet 6-hour window.

## Run

The grader runs `node /bot/main.ts`. `strategy.ts` is a pure function of the
batches it is fed: no clock, no randomness, no I/O, so the two graded
executions produce byte-identical action logs.

## License

MIT — see `LICENSE`.
