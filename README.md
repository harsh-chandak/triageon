# triageon

**Live:** https://triageon.harshnchandak.workers.dev

An on-call triage agent on Cloudflare. You paste what you are seeing into a chat
box; it opens an incident, works the triage as a sequence of durable steps, and
**stops and waits for a human** before it publishes anything. It remembers the
incidents it has already seen, and uses them on the next one.

Built on Workers AI (Llama 3.3), Durable Objects, Workflows and Workers static
assets.

---

## What it actually does

```
you ─▶ "checkout p99 is 4s, 502s climbing since 14:10"
       │
       ├─ IncidentAgent (Durable Object)
       │    mints inc_…, writes the timeline to its own SQLite,
       │    classifies title + severity with Llama 3.3,
       │    starts the triage workflow
       │
       ├─ IncidentCommander (a second Durable Object, above every room)
       │    correlates this incident with others open elsewhere
       │
       ├─ TriageWorkflow (Cloudflare Workflow) — durable, survives eviction
       │    1. collect-signals    gather the incident's signals   (seeded fixture — see below)
       │    2. recall-similar     semantic search (Vectorize), keyword scan as fallback
       │    3. draft-hypothesis   a TOOL LOOP: Llama 3.3 picks which tools to call
       │    4. draft-update       Llama 3.3 drafts the customer-facing status update
       │    5. await-approval     ⏸  parks here. indefinitely. waiting for a human.
       │    6. publish            only after you approve
       │
       │  …and if nobody answers step 5, a scheduled task escalates the severity.
       │
       └─▶ browser gets every step on both edges over the agent WebSocket
```

The interesting part is step 5. The workflow is not polling or holding a request
open — it is parked in durable storage. The Durable Object can be evicted, the
Worker redeployed, and the instance is still sitting at `await-approval` waiting
for `approveWorkflow()`. Approve it an hour later and it resumes at step 6 with
the drafted update intact.

Step 2 is the other one. Recall is not decoration: the hypothesis prompt is given
the incidents it found, so the same report produces a different hypothesis once
the agent has history. That is why all incidents in a room share one Durable
Object — a Durable Object's SQLite is per instance, so one instance per incident
would mean every incident started with an empty memory.

---

## What the agent decides for itself

Step 3 is not a prompt, it is a loop. The model is given five tools and chooses
which to call:

| tool | what it reads |
|---|---|
| `get_error_rate` | error-rate and exception signals |
| `get_queue_health` | queue depth, consumer health, retries |
| `get_recent_deploys` | what shipped recently |
| `search_past_incidents` | this room's memory |
| `escalate_severity` | raises severity, and can only raise it |

Capped at four model turns, and the last turn is made with **no tools offered** —
otherwise a model can end a triage having only ever called tools and never
answered. Every call it makes is written to the timeline, so you can see what
the agent chose to look at, not just what it concluded.

`escalate_severity` can only move severity up. A tool that could lower it would
let a model talk an incident quieter, which is the one direction nobody should
be able to take without a person.

### Recall by meaning, not by shared words

`recall-similar` embeds the report with `@cf/baai/bge-base-en-v1.5` and queries
Vectorize. The keyword scan is still there underneath, as the fallback: embeddings
need a network and a remote binding, and on the free plan "the daily Workers AI
allocation is spent" is an operating condition rather than a hypothetical. A
semantic failure degrades the step and is written to the timeline; it never
fails the triage.

### A commander that sees every room

`IncidentCommander` is a second Durable Object sitting above the rooms. Each room
reports an incident to it twice — when it opens and when it ends — and it ties
incidents together when they share at least two recall keywords and opened within
fifteen minutes of each other.

The rule is deterministic and spends no neurons. A correlation a model invented
could not be explained to the person being paged at 3am, and the console shows
the shared keywords so anyone can check the arithmetic.

It is deliberately **not** a dependency. The reports are fire-and-forget; an
unreachable commander is recorded in the timeline as `unavailable` and the triage
carries on. Making every room's triage wait on one shared Durable Object would be
the opposite of what a supervisor is for.

### A gate nobody answers is its own outage

An incident left in `awaiting_approval` climbs the severity ladder on a timer —
one level every ten minutes, at most twice, never past sev1. The schedule lives
in the Agent's SQLite and survives Durable Object eviction, and elapsed time is
measured from when the incident entered the gate and never reset, so a tick
delayed by eviction still sees the whole debt instead of forgiving the time the
object spent asleep.

## The four components the assignment asked for

| Required | Here | Why it is load-bearing, not bolted on |
|---|---|---|
| **LLM** | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Classification, keyword extraction, hypothesis and the status update. Behind a one-method seam (`TriageModel`) so the suite runs with no account. |
| **Workflow / coordination** | Cloudflare Workflows via the Agents SDK's `AgentWorkflow` | Six durable steps with a human gate in the middle. A plain request/response handler cannot park for an hour and come back. |
| **User input** | Chat page over the agent WebSocket, plus a JSON API | Served from the same Worker by the `ASSETS` binding. No build step. |
| **Memory / state** | Durable Object SQLite — timeline, incidents, recall memory | Read back into the prompt at step 2, which changes the output. Remove it and the triage gets worse, which is the test of whether memory is real. |

---

## Running it

```bash
npm install
npm test          # the whole suite, offline, no Cloudflare account needed
npm run typecheck
```

The test suite is deliberately runnable on a fresh clone with no Cloudflare
account, no `wrangler login` and no network. Workers AI has no local
implementation — the `AI` binding always reaches remote infrastructure, and can
consume your free allocation even under `wrangler dev` — so inference sits behind
`TriageModel` and every test injects a scripted model instead. `remoteBindings`
is off in `vitest.config.ts` for the same reason.

The Workflow tests are not mocks of a workflow. They drive the real Workflow
through `introspectWorkflowInstance` from `cloudflare:test`, stub the steps, park
the instance at `await-approval` and send the approval event.

### Locally, against real inference

```bash
npx wrangler login
npm run dev
```

`wrangler dev` runs the Worker, the Durable Object and the Workflow locally but
sends inference to real Workers AI, so this spends from your daily allocation.

### Deploying

```bash
npx wrangler login
npx wrangler deploy
```

First deploy creates the Worker and claims your `*.workers.dev` subdomain. Then:

```bash
curl https://triageon.<your-subdomain>.workers.dev/api/health
```

**Cost.** Workers AI's free allocation is 10,000 Neurons/day, reset at 00:00 UTC.
On the Workers **Free** plan, exceeding it makes further inference calls fail with
an error rather than billing you. On Workers **Paid** you are charged past the
allocation. This app needs no API token and no secret: Workers AI is reached
through the `AI` binding.

---

## HTTP API

The WebSocket is the real interface, but every step is reachable over HTTP so the
whole flow can be driven with `curl`.

| | |
|---|---|
| `GET /api/health` | `200 {ok, name}` |
| `POST /api/incidents` | `{text}` → `201 {incidentId}` — opens an incident and starts the triage |
| `GET /api/incidents/:id` | `200 {incident, events}`, or `404` |
| `POST /api/incidents/:id/decision` | `{approved, reason?}` → `202`. `409` if the incident is not awaiting approval |
| `WS /agents/incident-agent/:room` | the chat socket |

Errors are always `{"error":{"code":"…","message":"…"}}`.

---

## Verified on the deployed app

Not just locally. Against https://triageon.harshnchandak.workers.dev, in a
browser:

- A report classified by real Llama 3.3 as "Checkout API 502s and latency",
  sev2, with the hypothesis correctly naming deploy `4f1c9ab` from the signals.
- The workflow parking at `await-approval` — status `awaiting_approval`, step 6
  pending — and resuming through `publish` only after Approve was clicked.
- Reject, with a reason, leaving step 6 unrun and nothing published.
- **Recall working across incidents:** a second, similar report showed
  `Recalled 1: Checkout API 502s and latency [sev2]` in the console, and its
  hypothesis was written with that incident in the prompt.
- An unrelated report (a webhook consumer backlog) correctly selecting a
  different signal bundle and getting a different diagnosis, which is how the
  bundle-selection bug below was found.

The upgrades were verified the same way, in the browser against the live app:
the model choosing three tools and saying in its hypothesis that `get_error_rate`
returned nothing; those calls rendered in the timeline with their arguments and
outcomes; and two incidents in different rooms correlated on five shared
keywords, with the fleet panel reading "This incident is part of something
bigger" and naming the parent.

Four bugs only the deployed app could show, all now fixed and covered by tests:
the Workers AI response shape described at the end of this file;
`collect-signals` taking the *first* signal bundle that shared any word with the
report rather than the best-matching one — so a payments-webhook backlog matched
the checkout bundle on the single word "payment" and the triage confidently
blamed a checkout deploy; a tool whose answer was empty saying nothing about
being empty, so the model spent all four turns asking the same three tools again
(twelve calls where three would do); and the plural stemmer turning "redis" into
"redi", which still matched correctly but put a keyword in the console that no
human would recognise as the thing they typed.

Every one of them was invisible to a green test suite, and three of the four
were invisible because the test doubles were *better behaved than reality*: a
scripted model always returns a string, always answers, and never asks the same
question twice.

### A fifth, found by leaving an incident alone for an hour

The escalation watch fired as designed — `inc_mxannsim_27af` sat at the gate
and escalated sev2 to sev1 at 10.2 minutes, unattended. Letting it then sit
turned up three more things no test could have caught, because all three need
an hour of real time and a real Workflows instance:

- **Three of the ten declared timeline kinds were never emitted.**
  `hypothesis` and `draft_update` were in the type, labelled in the console and
  renderable, and nothing wrote them, so the two longest pieces of text the app
  produces survived only as step detail in a 206px rail while the 1,039px
  timeline beside it sat empty. The symptom was read as a CSS problem and was
  not one.
- **A resumed Workflow instance replays its cached steps and re-reports every
  edge**, which duplicated ten timeline rows. Ordinary Workflows behaviour,
  and the promotion above is now guarded against it.
- **`APPROVAL_TIMEOUT` is one hour, deliberately, and the cost of that is
  worth stating rather than hiding.** It is not a platform limit:
  `waitForEvent` defaults to 24 hours and the SDK's own approval example
  passes 7 days. An hour is short on purpose — a status-page draft nobody
  approved within the hour has been overtaken by the incident it describes,
  and failing is more honest than keeping a stale draft armed.

  What it costs: the escalation ladder is unaffected, because both rungs land
  by twenty minutes and sit well inside the window. But an incident still
  unanswered at sixty minutes ends in `failed`, which is terminal, so it
  leaves the commander's open set — and a correlation that is still true
  stops being drawn. The gate is the one place this app trades availability
  for honesty, and that is the trade it makes.

## What is stubbed, and what is not

**`collect-signals` reads a seeded fixture, not a live signal source.** There is no
Datadog, Sentry or PagerDuty integration here, and adding one is not interesting
— it is an API client. Everything else is real: the Durable Object, its SQLite,
the Workflow's durability and its human gate, the Workers AI calls, and the
WebSocket.

Also deliberately absent: authentication (any caller can reach the agent — see
`src/index.ts` for where a check belongs), multi-tenancy, and voice input. The
assignment allowed chat *or* voice; this is chat.

---

## Layout

```
src/
  index.ts              Worker entry. Routing order is the whole behaviour.
  shared/types.ts       Every cross-module type. One source of truth.
  shared/schema.ts      The database, as DDL.
  agent/                IncidentAgent — the Durable Object that owns an incident.
  workflow/             TriageWorkflow — the six durable steps.
  llm/                  The Workers AI seam and the prompts.
  memory/               The incident store and recall, as pure functions.
public/                 The chat page. No build step, no dependencies.
tests/                  One file per module, plus the Worker shell's own smoke test.
concord/contract.json   The build contract (below).
DESIGN.md               Generated from the decision log.
```

---

## How this was built

The four components were built in parallel, and the risk in doing that is not that
any one of them is wrong — it is that they each make a different reasonable
choice about the boundary between them. One writes timestamps as ISO strings
while another writes epoch integers. One calls the column `incident_id`, the
other `incidentId`. Both are defensible, both pass their own tests, and the
product is broken with nothing red anywhere.

So the boundaries were decided and frozen before any implementation existed:
53 decisions covering the state schema, the WebSocket envelope, the error shape,
the step vocabulary, the id format and the naming. They live in
[`concord/contract.json`](concord/contract.json), and `DESIGN.md` is generated
from the resulting decision log rather than written by hand, so it cannot drift
from what was actually enforced.

Two of those decisions were superseded mid-build, on purpose and with a reason
recorded — one of them because a custom error class does not survive a Durable
Object RPC boundary, so the agent's refusal path had to become a returned union
instead of a thrown error. `DESIGN.md` shows both, with the rationale.

The gate that enforced this is [concord-engine](https://www.npmjs.com/package/concord-engine).

The upgrades were built the same way, as a second contract bound on top of the
first: 24 more decisions, checked against the 45 already in force, none of which
contradicted one. Four more modules were then built in parallel against a system
that was already running.

One honest number, because the tool reports it and flattering it would be the
opposite of the point. Its own cost report says briefing the four workers cost
**210% more** than handing each of them the whole contract would have. With 82
decisions accumulated across both contracts, every brief carries all of them,
and on a contract this size the briefing boilerplate outweighs the saving. The
isolation still bought something real — no worker could reason about work it had
not been given — but on this project it did not buy tokens, and the README that
claimed otherwise would be the kind of unsourced number this whole approach
exists to avoid.

### Where that worked, and where it didn't

It worked for everything it was given. No module disagreed with another about a
timestamp, a column name, a status value, an error body or a step name, and the
four components integrated without a renegotiation.

It did not catch the one real integration bug, and the reason is worth writing
down. Two modules independently grew their own keyword logic, because the
contract named *recall keywords* in one module's goal while listing
*keyword extraction for recall* as an open question assigned to another. Each
implementation was internally consistent and each had a green suite. One capped
at eight terms and split on every character outside `[a-z0-9-]`; the other
capped at ten and deliberately kept dots, so the terms that actually
discriminate — `connection-pool`, `eu-west-1`, `api.example.com`, `v2.3` —
survived intact. The result was a store that wrote `api.example.com` and then
searched for `api`, `example`, `com`. Recall quietly returned less than it
should have, and nothing was red.

The gate compares decisions that have been *recorded*. Neither module recorded
one here, so there was nothing to compare: the contradiction existed only in
code. What found it was reading the two modules side by side at integration.
What proved it was a probe test asserting that the two agreed, which failed on
the caps and on the round trip before a line was changed.

The fix was to make it one module at one layer, `src/shared/keywords.ts`, since
writing a keyword and matching a keyword are the same decision and cannot live
in two places. `tests/keywords.test.ts` now asserts the property that was
violated: every string the normaliser produces tokenizes back to exactly
itself. Consolidating also kept the better half of each implementation — the
dot-preserving tokenizer from one, and the plural folding and digit-bearing
short tokens (`s3`, `p1`) from the other, with a guard so `postgres` is not
stemmed to `postgre`.

Both modules' authors independently flagged the overlap in their own hand-offs,
which is the part that generalises. The lesson is not that the gate failed. It
is that a subject two modules can both implement needs one owner named before
either starts, and that "who may decide this" and "who writes the code that
does this" have to be the same answer.

---

## Notes on the Cloudflare APIs used

Worth recording, because the docs and the shipped SDK had drifted while this was
written:

- `agents@0.35.0` exports `AgentWorkflow` from `agents/workflows` — a
  `WorkflowEntrypoint` with a typed RPC stub back to the Agent that started it,
  plus `waitForApproval()`, `reportProgress()` and `WorkflowRejectedError`. The
  human-approval gate is a first-class SDK feature; none of the documentation
  pages showed it.
- **`AI.run()` does not return `response` as a string when the model emits
  JSON.** The docs show `response: string`; in practice the binding parses the
  model's JSON first, so `response` arrives as an *object* and a
  `typeof === "string"` check silently rejects it. Every triage on the first
  deploy failed with "returned no text; got object" while the whole suite was
  green, because a scripted test model can only ever return a string. The seam
  now reads `choices[0].message.content` first (the binding answers with an
  OpenAI-shaped chat completion), falls back to `response` as a string, and
  re-serialises it when it is an object. `tests/llm.test.ts` covers all four
  shapes.
- **Workers AI function calling uses Cloudflare's flat tool shape**
  (`{name, description, parameters}`), not OpenAI's
  `{type:"function", function:{...}}` wrapper, and `arguments` comes back
  already parsed rather than as a JSON string. A tool result is fed back as two
  messages — an `assistant` turn echoing the call, then a `role: "tool"` turn —
  with no `tool_call_id` anywhere in the documented shape.
- **Vectorize is available on the Workers Free plan**: 30 million queried vector
  dimensions a month, 5 million stored, 100 indexes. The docs state what the
  allocation is but not what happens on Free when you exceed it — Workers AI
  fails closed; Vectorize is undocumented on that point.
- **`returnMetadata` and `filter` exist on `VectorizeQueryOptions`** in the
  generated runtime types even though the docs pages do not show them. Metadata
  filtering needs a metadata index created with the index, so this one
  over-fetches by one and drops the current incident in the isolate instead.
- `@cloudflare/vitest-pool-workers` has been renamed to
  `@cloudflare/vitest-plugin` and no longer receives updates. The new package is
  a Vite plugin (`cloudflareTest`), not a config wrapper, and it pins the
  December runtime — which is why `compatibility_date` is `2026-12-01`. Raise
  that date and the test runtime together, never alone, or the suite and
  production stop sharing runtime semantics.
