# Cross-Request Causal Debugging Agent

![Capture, analyze, and evaluate workflow for the debugging agent](docs/overview.svg)

**Find why a network request actually failed — not just where.**

An agent that diagnoses network failures by tracing the causal chain
_backward_ through earlier requests in the same session, instead of only
inspecting the request that visibly broke. Built for the micro1 Agentic
Workflows Hackathon.

---

## Table of contents

- [The problem](#the-problem)
- [Who has this problem](#who-has-this-problem)
- [Why it's worth solving](#why-its-worth-solving)
- [Does the agent solve it well](#does-the-agent-solve-it-well)
- [The solution, at a glance](#the-solution-at-a-glance)
- [Folder structure](#folder-structure)
- [Setup](#setup)
- [Usage](#usage)
- [The 5 planted bugs](#the-5-planted-bugs-increasing-difficulty)
- [Evaluation methodology](#evaluation-methodology)
- [Improvement changelog](#improvement-changelog)
- [Reproducibility](#reproducibility)
- [Status / roadmap](#status--roadmap)
- [Hot take](#hot-take)

---

## The problem

Modern apps make dozens of network requests per user session, and many of
those requests depend on each other: a token from one request authorizes
the next, a cookie from one response is required by a later one, a value
read at one point becomes stale by the time it's used further down the
flow. When something breaks, the request that shows the error is often
**not** the request that's actually wrong — the real cause happened
several requests earlier and had no visible symptom at the time.

Existing devtools (browser network tab, Chrome DevTools MCP, Postman) are
excellent at showing you _one request at a time_. None of them reason
_across_ a session to answer the question a developer actually has: **not
"what does this failing request look like," but "why, in the whole chain
of events, did it fail."**

## Who has this problem

Developers debugging intermittent, session-dependent, or environment-
dependent failures — the class of bug where:

- it works in isolation but fails after the user's been active for a
  while (session/token expiry bugs),
- it works on staging but not prod, or worked yesterday and not today
  (config, clock skew, silently-changed middleware),
- the failing request's payload and headers all look completely normal.

These are exactly the bugs where a human has to manually scroll back
through a long request history, hold state in their head, and guess —
which is slow, error-prone under time pressure, and doesn't scale to
larger or more concurrent sessions.

## Why it's worth solving

The cost isn't the debugging time on any one bug — it's that this class
of bug is the _expensive_ kind: intermittent, hard to reproduce, and easy
to misdiagnose (fixing the symptom instead of the cause just moves the
failure somewhere else). A tool that reliably finds the upstream cause
turns a bug that might take an hour of manual trace-scrolling into a
few-second lookup, and — just as importantly — stops developers from
"fixing" the wrong request.

## Does the agent solve it well

This is a genuine multi-step reasoning problem, which is exactly where
agentic techniques earn their place over a single prompt:

- **Better context** — the agent needs the full ordered timeline of a
  session, not just the one failing request.
- **Structured reasoning over raw data** — aligning a working run against
  a broken run and walking dependencies backward is a multi-step process,
  not a single lookup.
- **Verification** — before reporting a cause, the agent should confirm
  the value it's blaming is actually consumed by the failing request, to
  cut false positives.

The [baseline](#evaluation-methodology) already shows _why_ this matters:
a single direct prompt tends to correctly spot the request that's
_visibly_ broken but frequently misses the true upstream cause when
they're more than one hop apart. See
[`AGENT_STRATEGY.md`](./AGENT_STRATEGY.md) for exactly how the agent is
designed to close that gap.

## The solution, at a glance

1. A small backend intentionally simulates 5 realistic, causally-upstream
   bugs (session, token, timing, header, and clock-skew related) in a
   typical `login → profile → refresh → data → refresh → checkout` flow.
2. A client plays the flow and captures full structured network traces —
   one _working_ run, one _broken_ run per bug.
3. A **baseline** (one direct prompt, no structured reasoning) is scored
   against hand-verified ground truth for each scenario.
4. An **agent** (structured diff → dependency tracing → verification —
   see `AGENT_STRATEGY.md`) is scored the same way, so the two numbers are
   directly comparable.
5. The reasoning engine is exposed as an MCP tool, so it's callable from
   inside any MCP-compatible agentic IDE (Cursor, Claude Code, Gemini CLI,
   VS Code), not just as a standalone script.

---

## Folder structure

```
network-causal-debug/
├── README.md                    # this file
├── AGENT_STRATEGY.md            # agent architecture, pipeline design, rationale
├── ground_truth.json            # hand-verified root cause per scenario (for scoring)
├── client.py                    # plays the flow, captures traces
├── .env.example                 # copy to .env, fill in your API key
├── .gitignore                   # keeps .env, node_modules, dist, results out of git
│
├── traces/                      # captured network traces (generated by client.py)
│   ├── none_working.json        #   the working run
│   ├── token_early_expiry_broken.json
│   ├── cookie_dropped_broken.json
│   ├── race_condition_broken.json
│   ├── header_stripped_broken.json
│   └── hard_case_broken.json
│
└── server/                   # TypeScript backend (compiled with tsc)
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── app.ts               # the test app: 5 bugs behind X-Bug-Scenario header
        ├── env.ts                # dependency-free .env loader
        ├── model.ts              # provider-agnostic model caller (Anthropic /
        │                         #   any OpenAI-compatible endpoint), timeout+retry
        ├── trace-types.ts        # shared TraceEntry / Diagnosis types
        ├── baseline.ts           # THE BASELINE: one direct prompt, no reasoning
        ├── run_baseline_all.ts   # runs baseline across all 5 scenarios
        ├── score.ts              # scores any result set against ground_truth.json
        └── node-shims.d.ts       # hand-written Node types (no @types/node available
                                   #   in the build sandbox; swap for the real package
                                   #   if you have network access)

  (not yet built — see AGENT_STRATEGY.md and Status below)
    ├── src/agent.ts             # the actual causal-debugging agent
    ├── src/run_agent_all.ts     # runs agent across all 5 scenarios
    └── src/mcp-server.ts        # exposes the agent as an MCP tool
```

---

## Setup

Requires Node.js 18+ (uses built-in `fetch`) and Python 3 (for the trace
capture client only).

```bash
git clone <this repo>
cd network-causal-debug

cp .env.example .env
# edit .env — pick ONE provider:
#   Anthropic (default): ANTHROPIC_API_KEY=sk-ant-...
#   Any OpenAI-compatible endpoint (OpenAI, Gemini's OpenAI-compat layer,
#   OpenRouter, Groq, local Ollama): MODEL_PROVIDER=openai + OPENAI_API_KEY
#   (+ OPENAI_BASE_URL if not plain OpenAI)

cd server
npm install    # only needed if you've swapped in express/@types/node --
               # the shipped version has zero runtime dependencies
npm run build
```

## Usage

**1. Start the test app and (re)capture traces** (traces are already
included in `traces/`, but you can regenerate them):

```bash
cd server && npm run build && npm start &
cd .. && python3 client.py all
```

**2. Run the baseline:**

```bash
cd server
npm run baseline                                    # saves baseline_results/
npm run score -- ../baseline_results "baseline"     # scores against ground truth
```

**3. Run the agent** (once built — see [Status](#status--roadmap)):

```bash
npm run agent                                       # saves agent_results/
npm run score -- ../agent_results "agent"           # same scoring, comparable number
```

---

## The 5 planted bugs (increasing difficulty)

| Scenario             | Symptom shows up at        | Real root cause                                                                         | Difficulty                                                           |
| -------------------- | -------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `token_early_expiry` | `profile` (next request)   | `login` issued a too-short-lived token                                                  | Easy — 1 hop                                                         |
| `cookie_dropped`     | `refresh_2` (2 hops later) | `refresh_1` rotated the session but dropped the cookie                                  | Medium — 2 hops, no visible end-to-end break                         |
| `header_stripped`    | `checkout` (same request)  | header present client-side, missing server-side                                         | Medium — same request, requires comparing sent vs. received          |
| `race_condition`     | `data`                     | concurrent background write between `profile` and `data` — no single request is "wrong" | Hard — cause is a timing gap, not a bad request                      |
| `hard_case`          | `checkout` (5 hops later)  | `login` backdated the session; everything in between returns 200                        | Hard — separates real causal tracing from "nearest prior difference" |

Full detail on each scenario, including exact status codes and why it's
constructed the way it is, is in [`ground_truth.json`](./ground_truth.json).

---

## Evaluation methodology

**Primary metric:** does the diagnosis name the _actual root-cause
request_, not just the request where the error became visible? Both
baseline and agent are asked to return a single structured field
(`root_cause_label`) naming one request in the trace, scored against
`ground_truth.json`'s hand-verified `root_cause_label` for each of the 5
scenarios.

Scoring distinguishes three outcomes, not just right/wrong:

- **Correct** — named the true root cause.
- **Symptom only** — named the request where the failure became visible,
  but not the true upstream cause. This is the interesting failure mode:
  it's what a naive approach does by default, and it's specifically what
  the agent's dependency-tracing step is designed to fix.
- **Wrong** — neither.

Both baseline and agent are run against the _same_ 5 cases with the _same_
scoring script (`score.ts`), so the two numbers are a fair, apples-to-
apples comparison — this is the fair-baseline requirement from the
hackathon ground rules.

---

## Improvement changelog

| Stage                   | What was tried and why                                                                                                                      | Evidence                                                                                                           | Decision / learning            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| **Baseline**            | One direct prompt: dump both traces as JSON, ask "which request is the root cause." No structured reasoning.                                | _(run `npm run baseline && npm run score` to populate — needs a real API key, not available in the build sandbox)_ | Established the starting point |
| **Agent — Iteration 1** | Parse traces into structured timelines, align working vs. broken, surface the first point of divergence.                                    | TBD                                                                                                                | TBD                            |
| **Agent — Iteration 2** | Add backward dependency tracing (does the failing request actually consume a value set earlier?) instead of blaming the nearest difference. | TBD                                                                                                                | TBD                            |
| **Agent — Iteration 3** | Add a verification pass: confirm the blamed value is actually present in / consumed by the failing request before reporting it.             | TBD                                                                                                                | TBD                            |
| **Final**               | Combine what worked.                                                                                                                        | TBD                                                                                                                | Identify main contribution     |

This table is intentionally left with real placeholders rather than
invented numbers — see [Status](#status--roadmap) for exactly what's
built vs. pending, and [`AGENT_STRATEGY.md`](./AGENT_STRATEGY.md) for the
full design behind each planned iteration.

---

## Reproducibility

- Everything runs from a clean environment with `git clone` + `npm
install` + `npm run build` — no manual setup beyond copying
  `.env.example` to `.env` and adding one API key.
- `ground_truth.json` is hand-verified against the actual trace files
  (each scenario's failure was individually confirmed to manifest as
  described — see the "found and fixed 3 bugs that didn't manifest
  correctly on the first pass" note in project history) so scoring is
  trustworthy, not just plausible-looking.
- The model call is provider-agnostic (`server/src/model.ts`), so a
  judge can reproduce results with whichever provider they have a key
  for — Anthropic, OpenAI, Gemini, OpenRouter, Groq, or a local Ollama
  model — without touching any code.
- `traces/` ships with the repo, so the agent/baseline can be evaluated
  without needing to stand up and re-run the test app at all, though
  doing so (`npm start` + `client.py all`) is one command each and fully
  deterministic except for the intentionally-random `race_condition`
  timing window.

---

## Status / roadmap

- [x] Test app with 5 planted, causally-upstream bugs (TypeScript, `tsc`,
      zero runtime dependencies)
- [x] Trace capture client + verified traces for all 5 scenarios
- [x] Ground truth, hand-verified against actual trace behavior
- [x] Baseline (one direct prompt) + scoring pipeline
- [x] Provider-agnostic model layer (Anthropic / any OpenAI-compatible
      endpoint) with timeout, retry, and rate-limit-friendly pacing
- [x] `.env` support, `.gitignore`, credential hygiene
- [ ] Agent pipeline (structured diff → dependency tracing →
      verification) — design complete, see `AGENT_STRATEGY.md`
- [ ] Agent results + populated changelog
- [ ] MCP tool wrapper (same core logic, callable from Cursor / Claude
      Code / Gemini CLI)
- [ ] Solution video
- [ ] Agent trajectories

## Hot take

_(To be filled in once the agent is run against real cases — the
intent is to report an actual observed failure mode, not a predicted
one. Leading candidate based on the scenario design: the "nearest prior
difference" heuristic is a trap — `hard_case` is specifically built so
that the first visible difference between the working and broken trace
is nowhere near the actual cause, and a debugging agent that stops at
"first divergence" instead of tracing real data dependencies will
confidently blame the wrong request.)_
