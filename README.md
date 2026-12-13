# makefun-pump-replay-2043

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Frrostless/makefun-pump-replay-2043/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Frrostless/makefun-pump-replay-2043/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic, conservative paper-trading bot for the make.fun bounty "Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)": confirmed-momentum entries in 0.05 SOL tranches (at most 0.15 SOL per coin, 0.75 SOL total, at most 24 momentum buys), a hard drawdown budget that halts new risk at 99% of starting marked equity and flattens everything at 97.2%, and minimum-size probe round trips on deep curves to bank the distinct-coin guardrail. Decisions depend only on the replay stream, so two runs produce identical order logs.

## Run it

```sh
node main.ts
```

Reads the replay harness stream on stdin and writes order replies on stdout, per the vendored `vendor/makefun-bot.ts` shim from the competition kit. Paper trading only; no real funds.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
