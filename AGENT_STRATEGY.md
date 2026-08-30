# Agent Implementation Strategy

This is the design for the piece not yet built (see `README.md` →
Status). It exists as a document first, deliberately, so the
architecture is settled before code — and so the reasoning behind each
design choice is legible to judges independent of the code itself.

---

## 1. Design philosophy: why not just a bigger prompt

The baseline already proves the failure mode of "one direct prompt": it
tends to find the request that's *visibly* broken, but loses accuracy as
soon as the true cause is more than one hop away, or isn't a "bad"
request at all (the `race_condition` case). Just writing a longer, more
careful prompt around the same raw-dump approach doesn't fix this — the
model still has to do multi-hop dependency reasoning over unstructured
JSON in a single pass, with no way to check its own work.

**The alternative this project takes: a tool-using agent loop, not a
single prompt.** Instead of dumping both traces and asking one question,
the agent is given a small set of purpose-built tools to *investigate*
the traces step by step, and must call a grounded, code-backed
verification tool before it's allowed to finalize an answer. This is a
genuinely different shape of solution, not a prompt-engineering
variation on the baseline — and it's also what produces the "agent
trajectories" deliverable almost for free, since every tool call is
already a structured trajectory entry.

**Why not the opposite extreme — a fully deterministic script with no
LLM at all?** Because several of the planted bugs need semantic
judgment a fixed rule set won't generalize past this specific test app:
`hard_case`'s error is `session_stale_reauth_required`, and connecting
that to "trace back to whichever request could have made the session
look old" requires reading and reasoning about the error semantics, not
just diffing JSON. The design below puts deterministic, code-backed
logic where it's reliable (finding where a value originated, confirming
a dependency actually exists) and LLM reasoning where judgment is
actually needed (which candidate is *the* cause, and why).

---

## 2. Architecture

```
                    ┌─────────────────────────────┐
                    │   Agent loop (LLM + tools)   │
                    │                              │
  traces  ────────► │  1. list_requests            │
                    │  2. diff_requests             │
                    │  3. find_value_origin          │
                    │  4. check_value_consistency     │
                    │  5. verify_dependency (grounded) │
                    │  6. submit_diagnosis              │
                    │                              │
                    └───────────┬──────────────────┘
                                │
                    trajectory  │  diagnosis
                    (all tool   │  {root_cause_label,
                     calls +    │   explanation}
                     results)   ▼
                    agent_results/<scenario>.json
                    agent_results/<scenario>_trajectory.json
```

The LLM never sees the raw trace dump. It sees only what it asks for,
through tools — this is the "better context" design choice: structured,
on-demand context instead of an undifferentiated wall of JSON.

---

## 3. Tools

Each tool is a plain function, deterministic and testable on its own
(no model involved), that the agent calls via function-calling. Backing
logic lives in `agent.ts`, built on top of the same `TraceEntry[]`
shape `baseline.ts` already uses.

| Tool | Signature | What it does |
|---|---|---|
| `list_requests` | `() → {label, method, url, status}[]` for both traces | Orientation — the agent's first call, gives it the shape of the flow without full detail |
| `get_request` | `(trace: "working"\|"broken", label) → full request/response` | Zoom into one request when needed |
| `diff_requests` | `(label) → structured diff` of status/headers/body between working and broken for that label | Cheap way to spot what changed at a specific point |
| `find_value_origin` | `(trace, value_substring) → {origin_label, consumed_by: label[]}` | Given a token/cookie/context value seen somewhere, finds which request *produced* it (via `Set-Cookie` / response body) and every request that *consumed* it (via `Authorization` / `Cookie` / query params). This is the core dependency-tracing primitive. |
| `check_value_consistency` | `(trace, field_name) → {label, value, timestamp}[]` | Scans every response for a repeated field (e.g. `profile_version`) across the timeline and returns each reading with its timestamp — built specifically to catch `race_condition`: two reads of the same field disagreeing with no request between them that changed it. |
| `verify_dependency` | `(candidate_label, target_label) → {consumed: boolean, evidence}` | **Grounded, code-only check** — does `target_label`'s request actually send a value that traces back to `candidate_label`'s response? Not an LLM judgment call; this is a real string/value match against the trace data. This is what the agent must call before it's allowed to submit a diagnosis. |
| `submit_diagnosis` | `(root_cause_label, explanation, confidence: "high"\|"low")` | Ends the loop. If `confidence: "low"`, the runner treats this as a signal worth flagging in the trajectory log even though the score only checks `root_cause_label`. |

`verify_dependency` is the load-bearing design choice here: it's the
difference between "the model says it's confident" and "the claim is
checked against actual data." A model can be fluent and wrong; a string
match against the trace either finds the dependency or it doesn't.

---

## 4. Agent loop

```
1. runner calls list_requests() automatically, feeds result as first
   context (saves the model a trivial first tool call)
2. loop (max 8 tool calls):
     model calls a tool (diff_requests / find_value_origin /
       check_value_consistency / get_request)
     runner executes it, returns result, appends to trajectory
     if model calls submit_diagnosis:
         if it has NOT yet called verify_dependency for that
           root_cause_label → runner rejects the submission with a
           message ("call verify_dependency before submitting") and
           the loop continues
         else → done, return the diagnosis
3. if loop hits max calls without a valid submission → runner forces
   a submission using the best candidate from the trajectory so far,
   marked confidence: "low" (this itself becomes an interesting
   trajectory/failure-mode data point, not a silent failure)
```

Enforcing "must verify before submit" at the runner level (not just
asking nicely in the prompt) is deliberate — it's a real, code-level
guardrail rather than a suggestion the model can skip under time
pressure or ambiguity.

---

## 5. How each planted bug maps to the design

| Scenario | What makes the naive approach fail | What in the design specifically catches it |
|---|---|---|
| `token_early_expiry` | — (baseline already tends to get this) | `diff_requests` on `profile` shows the auth failure; `find_value_origin` traces the token back to `login` in one hop |
| `cookie_dropped` | Cause is 2 hops back, and the flow doesn't visibly break end-to-end | `find_value_origin` on the session cookie used at `refresh_2` traces back to `refresh_1`'s response, which is missing the `Set-Cookie` header entirely — a direct, checkable fact |
| `header_stripped` | Same request, but "client didn't send it" vs. "stripped in transit" look identical from the error alone | `get_request` on `checkout` in the *broken* trace shows the outgoing `X-Client-Context` header was present in what the client sent (per `client.py`'s captured `request_headers`) — `verify_dependency` confirms the value's origin (`data`'s response) doesn't match what the server actually required |
| `race_condition` | No single request is "wrong" — the cause is a timing gap | `check_value_consistency` on `profile_version` is purpose-built for exactly this: it shows the value read at `profile` and the value checked at `data` disagree, with nothing between them |
| `hard_case` | First divergence is 5 requests away from the real cause; naive "nearest prior difference" heuristics get this wrong | `find_value_origin` walks the session's provenance back to `login` (the only request that touches session `created` timing); `verify_dependency` confirms `checkout`'s staleness check is a function of that value, not of anything closer in the timeline |

---

## 6. Output format (kept identical to the baseline, on purpose)

```json
{
  "scenario": "hard_case",
  "root_cause_label": "login",
  "explanation": "...",
  "confidence": "high",
  "tool_calls_used": 5
}
```

Same `root_cause_label` / `explanation` shape as `baseline.ts`'s
`Diagnosis` type, so `score.ts` scores both with zero changes — the
whole point is a fair, apples-to-apples number.

## 7. Trajectory logging (→ hackathon deliverable #4, for free)

Every tool call, its arguments, and its result gets appended to
`agent_results/<scenario>_trajectory.json` in order. This satisfies the
"Agent trajectories" deliverable directly: each trajectory is easy to
follow from instructions → tool call → result → next decision, exactly
as the brief asks, because that's literally the mechanism the agent runs
on — nothing needs to be reconstructed after the fact for the
submission.

---

## 8. Build order (maps to the Improvement Changelog)

1. **Iteration 1** — `list_requests` + `diff_requests` only, no
   dependency tracing yet. Expect: catches `token_early_expiry` and
   `header_stripped` (single-hop or same-request), still misses
   `cookie_dropped`, `race_condition`, `hard_case`.
2. **Iteration 2** — add `find_value_origin`. Expect: catches
   `cookie_dropped` and `hard_case` (multi-hop provenance), race
   condition still likely missed since it's not a provenance problem.
3. **Iteration 3** — add `check_value_consistency`. Expect: closes
   `race_condition`.
4. **Iteration 4** — add the `verify_dependency` requirement before
   `submit_diagnosis`. Expect: doesn't necessarily change which cases
   pass, but should reduce *confident, wrong* answers — measured
   separately from raw accuracy in the eval output.

Each iteration is run against the same 5 scenarios with the same
`score.ts`, so the changelog in `README.md` gets filled in with real
before/after numbers per step, not estimates.

## 9. Explicitly out of scope for this hackathon window

- **Memory across sessions** — not applicable here; each diagnosis is a
  single working/broken trace pair, not a multi-session history. Noted
  explicitly rather than bolted on for the sake of using the word
  "memory."
- **Multi-agent orchestration** — one agent with several tools and a
  verification gate covers all 5 cases; splitting into multiple agents
  (e.g. a separate "investigator" and "verifier" agent) was considered
  but the brief is explicit that purposeful choices matter more than
  component count, and `verify_dependency` being a deterministic
  function rather than a second LLM already gets the reliability benefit
  without the added orchestration complexity/cost.
