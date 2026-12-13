# Pump paper replay bot — strategy sheet (Dec 13 free replay)

Re-implemented 2026-12-13 from our conservative parameter sheet for
this field's fresh repository; `vendor/makefun-bot.ts` is the
competition kit's replay/v2 shim, copied unchanged as its header
instructs.

## Goal
- Finish above holding cash; only then do places pay.
- Protect the downside first: a small positive window beats a blowup.
- Cash is a position when no coin passes every filter.

## Sizing
- Tranches of 0.05 SOL; at most 0.15 SOL per coin, 0.75 SOL total.
- Momentum buys capped at 24 for the whole run (fees punish churn).
- At most one new coin opens per batch; adds need +6% and 45 slots.

## Entry filters (40-slot flow window)
- Net inflow at least 3.0 SOL, at least 10 buys, 8 distinct buyers.
- Price up 18–65% in the window and within 2% of the window high.
- Flow accelerating: newer half at least 1.1× the older half.
- Real quote reserve at least 15 SOL; 360-slot re-entry wait.

## Exits
- Hard stop −4% on liquidation value; trailing stop arms at +5%
  peak and exits on a 3.5% giveback; half off at +12%.
- 220-slot time stop; creator sell after entry exits immediately.
- Flow fade: after 100 slots, a losing position with 0.5 SOL net
  outflow over 20 slots is closed.

## Drawdown guard
- Marked equity (liquidation value, not spot) at 99% of start stops
  new momentum entries.
- At 97.2% of start, or 3% below the equity peak, everything sells.

## Guardrail probes
- 0.01 SOL round trips on curves with at least 30 SOL real reserve,
  at most two per batch, until 21 distinct coins are banked.
- Probes sell on the next batch; they exist to learn flow cheaply.

## Determinism
- Decisions read only the hello/batch/orders/slot stream; no clock,
  randomness, or environment, so both grading runs match byte for byte.
