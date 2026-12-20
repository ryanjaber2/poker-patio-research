# Poker Patio research

A four-street Texas Hold’em simulator for two to ten seats. The experiment asks how much a strategy trained against a fixed opponent can recover when that opponent learns to exploit it.

## Run locally

Use Node.js 22 or newer. Tested on Node.js 26.15.0. No package install or account is needed for simulation. Keep the three versioned files together. The simulator reads the hand evaluator from the userscript without running the browser automation.

```sh
node patio-v1.61.58-solver.cjs 9 90000 18000 581210
```

The arguments are seats, training iterations, evaluation hands per opponent and random seed. The command prints the policy’s mean big blinds per hand and the difference from v1.61.57 on paired deals. A positive difference means the new strategy earned more or lost less.

## Findings

The original solver opened too many weak hands and handled the first preflop raise poorly against an opponent trained on its strategy. In a separate diagnostic, replacing preflop decisions with the reference policy recovered 0.44 big blinds per hand against that counter but cost 0.10 against a pressure-heavy style.

Version 1.61.58 tracks how often opponents raise, call and fold to repeated raises. It uses those table-level observations to mix the learned policy with a conservative reference. At two and three seats it starts with v1.61.57 and waits for evidence before changing play. An extra value-raising adjustment requires both frequent reraises and resistance to folding.

| Simulated opponents | v1.61.57 | v1.61.58 |
| --- | ---: | ---: |
| Counter trained against v1.61.57 | −0.361 | +0.337 |
| Counter retrained against a frozen read | +0.460 | +0.496 |
| Pressure-heavy | +0.064 | +0.263 |
| Mixed lineup | +0.099 | +0.138 |
| Opponents switching styles | +0.106 | +0.242 |
| Other seats using v1.61.57 | −0.207 | −0.097 |

Results are mean big blinds per hand across nine table sizes and three training seeds. Against the original counter, the average improved at each size. Heads-up still averaged −0.097 big blinds per hand against it. Some individual matchups worsened. The 7,290,000 paired comparisons reuse cards across styles. The benchmark does not establish a human win rate, an equilibrium or a profit guarantee.

## Reproduce the benchmark

```sh
node counter.cjs
```

The full run uses nine worker threads and can take several minutes. It writes `replay.json`. Compare its `summary`, `bySeats` and `regressions` fields with [results.json](results.json). The packaged test harness uses local paths, so its file hash differs from the original workspace run. Optional commands `node counter.cjs diagnose` and `node counter.cjs short` regenerate the diagnostic inputs. Without them the benchmark uses the archived diagnostics.

Each simulation starts with equal stacks of 35, 50 or 100 big blinds. Rake is 4% capped at four big blinds, with no rake before a flop. The solver groups similar hands, samples future outcomes and limits raise sizes and the number of raises. Counterstrategies train against fixed snapshots. This leaves many real-game situations untested.

## Browser userscript

[The v1.61.57 userscript](patio-v1.61.57-autoplay.user.js) is included unchanged. Its browser strategy is separate from the v1.61.58 offline experiment. It can automate actions, open tables, rebuy play chips and store opponent observations locally. Review its permissions and use it only in environments that explicitly allow automation. The simulator requires no browser installation.

This project is independent of Poker Patio. The included results come from simulated hands.
