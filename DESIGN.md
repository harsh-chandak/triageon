# triageon

A deployed Cloudflare agent that triages an on-call incident from chat: a Durable Object holds the incident timeline and past-incident memory in SQLite, a Workflow runs the triage as durable steps and pauses for human approval before publishing a status update, and Workers AI (Llama 3.3) does the classification and drafting.

## Scope

**In.** One Worker serving a static chat front end plus the agent routes; IncidentAgent (Durable Object via the agents SDK) owning incident state, timeline and recall memory in SQLite; TriageWorkflow (AgentWorkflow) running collect-signals, recall-similar, draft-hypothesis, draft-update, await-approval, publish; Workers AI Llama 3.3 behind an injectable model seam so the suite runs with no Cloudflare credentials; Vitest suite on @cloudflare/vitest-plugin covering the Durable Object, the Workflow via introspection, and the served page; README and a DESIGN.md generated from this decision log

**Out.** Real integrations with PagerDuty, Datadog or Sentry - collect-signals reads a seeded fixture and the README says so plainly; Authentication and multi-tenancy; Voice input - the assignment allows chat or voice and this is chat; Running the deploy - the Cloudflare account is the user's and he deploys it himself; Publishing anything to npm

## Decisions in force

Generated from the decision log. Every entry was recorded before or during
the work, and each one was enforced on every worker that touched it.

### api-contract

- **approval decision route** — `POST /api/incidents/:id/decision -> 202`
  Accepts {approved,reason} and returns 202, not 200, because the workflow resumes asynchronously and the response is an acknowledgement rather than the outcome. 409 CONFLICT when the incident is not awaiting_approval.  
  <sub>d-033 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **chat page route** — `GET / -> 200`
  Served from the ASSETS binding by fall-through, so the demo is one URL with nothing to build.  
  <sub>d-029 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **health route** — `GET /api/health -> 200`
  Body is {ok:true,name:"triageon"}. The first thing anyone curls after a deploy, and the cheapest proof the Worker is live without spending a neuron.  
  <sub>d-030 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **open incident route** — `POST /api/incidents -> 201`
  Accepts {text} and returns {incidentId}. 201 because it creates a resource. Exists alongside the WebSocket so the whole flow is demonstrable with curl, which a reviewer will do before opening a browser.  
  <sub>d-031 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **read incident route** — `GET /api/incidents/:id -> 200`
  Returns {incident,events} so the timeline can be inspected without a socket; 404 NOT_FOUND for an unknown id.  
  <sub>d-032 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>

### convention

- **a human-message frame while an incident is already active** — `A human-message frame opens a new incident only when the room holds no incident in a non-terminal status (new, triaging, awaiting_approval). Otherwise it appends a human_message event to that incident and broadcasts timeline-event only: no second incident-opened frame, and no second workflow. The same rule governs POST /api/incidents, which returns 201 with the active incident id in that case.`
  One IncidentAgent instance per room holds many incidents, so a room that opened an incident per chat line would start a triage workflow per line and the approve/reject frames would have no single incident to land on. Writing the rule down tells the ui unit that a follow-up message produces a timeline-event and not a second incident-opened, which its reducer would otherwise treat as a new incident.  
  <sub>d-050 · worker:agent (lead) · 2026-12-05T03:12:29.443Z</sub>
- **client to server websocket message types** — `Exactly three: human-message with {text}, approve with {reason} optional, reject with {reason} required. Anything else is answered with an error frame of code BAD_REQUEST and is not acted on.`
  Naming the full set stops the front end sending a message the agent never handles, which fails silently over a WebSocket.  
  <sub>d-013 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **decision result codes** — `DecisionResult is {ok:true} or {ok:false, code, message} where code is CONFLICT, NOT_FOUND or UPSTREAM_FAILED. src/index.ts maps the code straight to its bound HTTP status, so UPSTREAM_FAILED becomes 502 and not 409.`
  The agent worker flagged that the original two-code union could not express an upstream failure, so when approveWorkflow threw it had to return CONFLICT - telling the caller 409, 'the incident is not awaiting approval', when the truth was that the workflow service could not be reached. Returning a misleading status is worse than the extra union member. Throwing instead was correctly rejected: it would surface as a 500 with no body in the bound error shape.  
  <sub>d-059 · pm:harsh (pm) · 2026-12-05T03:27:18.825Z</sub>
- **durable object instance naming for incidents** — `One IncidentAgent instance per chat room, addressed by room name, not one per incident. The room name comes from the URL segment in /agents/incident-agent/:room and defaults to the literal string 'default'. The Worker's /api/* routes resolve the same instance with getAgentByName(env.IncidentAgent, room) where room is the 'room' query parameter or 'default'. A single instance therefore holds many incidents and their shared recall memory.`
  Recall memory only works if past incidents live in the same SQLite database as the current one, and a Durable Object's storage is per instance. One instance per incident would give every incident an empty memory, which would make the memory component decorative - the exact failure the assignment's four components are meant to avoid.  
  <sub>d-045 · pm:harsh (pm) · 2026-12-05T02:57:29.799Z</sub>
- **error response body shape** — `Every non-2xx HTTP response body is {"error":{"code":"SCREAMING_SNAKE","message":"human sentence"}} with a matching status. The codes in use are BAD_REQUEST 400, NOT_FOUND 404, CONFLICT 409 and UPSTREAM_FAILED 502. Never a bare string body and never a lone message field.`
  The Worker, the agent and the front end all serialise or parse this. Left open, three units each invent a shape and the UI error path renders undefined.  
  <sub>d-011 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **front end dom hook names** — `Element ids (exported as IDS in public/app.js, one per container init() looks up): connection-status, error-banner, incident-card, timeline, report-form, report-input, report-submit, workflow-steps, approval-panel, reject-reason, approve-button, reject-button. Visual state rides on data attributes, never on class names alone: data-connection=connecting|open|closed on #connection-status; data-severity=sev1|sev2|sev3 and data-status=<incident status> on the badges inside #incident-card; data-step=<one of the six bound step names> and data-progress=pending|running|complete|failed on each li.step inside #workflow-steps, plus data-awaiting="true" on the single step that is waiting on the human; data-kind=<one of the eight bound timeline event kinds> on each li.event inside #timeline; data-active=true|false on #approval-panel. Everything inside #incident-card, #workflow-steps and #timeline is addressed by class (step, event, badge, incident-title, approval-prompt — exported as CLASSES) rather than by id, because those three containers are re-rendered wholesale from the pure render helpers and an inner id would be destroyed on every paint.`
  The six step rows and both decision controls are the hooks tests/ui.test.ts asserts on, so they need written names before the markup and the reducer can be checked against each other. Ids are reserved for the containers init() calls getElementById on; state is a data attribute so the CSS encodes severity, status and progress by selector and the test can assert on the encoding rather than on display text, which is free to change. Nothing inside a re-rendered container gets an id, so no hook can be silently dropped by a repaint.  
  <sub>d-052 · worker:ui (lead) · 2026-12-05T03:15:14.606Z</sub>
- **front end module purity** — `public/app.js is a plain ES module with no build step and no dependencies. It exports pure functions, including reduce(state,message) returning the next state, and touches document only inside init(), which index.html calls from an inline module script. Importing app.js must have no side effects.`
  This is what makes the front end testable without jsdom or a bundler. A module that reaches for document at import time cannot be imported by the runner, and the UI becomes the one unit with no acceptance check.  
  <sub>d-021 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **how the agent relays workflow progress, completion and failure** — `onWorkflowProgress appends one workflow_progress event per edge and broadcasts workflow-progress only, never also a timeline-event for the same edge. Seeing step await-approval with status running is what moves the incident to awaiting_approval and broadcasts status-changed; no other unit writes incident status. onWorkflowComplete sets published and onWorkflowError sets failed, and neither overwrites a status that is already terminal (published, rejected, failed), so a rejection recorded by submitDecision survives the WorkflowRejectedError that follows it.`
  The workflow has no sql tag and the agent RPC surface is bound to three methods, so the only route from a workflow step to the database is these three callbacks: the mapping has to be written down somewhere or the incident never reaches awaiting_approval and submitDecision can only ever answer 409. Broadcasting both frames for one edge would make the UI draw every step twice, and rejectWorkflow deliberately throws inside the workflow, so onWorkflowError fires on the normal rejection path and must not relabel it failed.  
  <sub>d-051 · worker:agent (lead) · 2026-12-05T03:12:42.639Z</sub>
- **incident agent rpc surface called by the worker entry** — `IncidentAgent exposes exactly three public async methods that src/index.ts calls over a Durable Object stub, typed as IncidentAgentRpc in src/shared/types.ts: openIncidentFromText(text) returning {incidentId}; getIncidentView(incidentId) returning IncidentView or null; submitDecision(incidentId, approved, reason?) returning a result union, either {ok:true} or {ok:false, code:'CONFLICT'|'NOT_FOUND', message}. submitDecision never throws for an expected refusal - it returns ok:false - because a thrown error crossing a Durable Object RPC boundary arrives as a plain Error with its class gone, so the entry point could not map it back to a status code.`
  Supersedes the first version of this decision, which had submitDecision throw ConflictError. That was wrong: instanceof does not survive Durable Object RPC serialisation, so src/index.ts would have had to match on an error message string to produce a 409 - exactly the kind of brittle coupling a bound interface is supposed to remove. A result union is typed, survives the boundary intact, and makes the refusal path explicit in the signature. Caught while writing the PM-owned entry point, before any worker started.  
  <sub>d-046 · pm:harsh (pm) · 2026-12-05T02:59:16.468Z</sub>
- **incident id format** — `inc_ followed by base36 epoch milliseconds, an underscore, and 4 lowercase hex characters: inc_m4k2p1_9f3a. Minted only by IncidentAgent; no other unit generates an incident id.`
  Sorts lexicographically by creation time, short enough to read aloud on a call, and collision-resistant enough for a demo. A single minting site means the format cannot drift between units.  
  <sub>d-010 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **incident memory recall interface** — `src/memory/store.ts exports exactly: createTables(sql), openIncident(sql,row), appendEvent(sql,e), listEvents(sql,incidentId), setStatus(sql,incidentId,status,updatedAt), setWorkflowId(sql,incidentId,workflowId), getIncident(sql,incidentId), rememberIncident(sql,memory), recallSimilar(sql,keywords,excludeIncidentId,limit). Reads return undefined or an empty array on a miss and never throw.`
  The memory unit writes these and the agent and workflow units call them at the same time. One written-down signature list is what lets all three be built in parallel instead of in sequence.  
  <sub>d-015 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **keyword extraction for recall** — `There is exactly ONE keyword module: src/shared/keywords.ts, owned at PM layer, and it is the only place that turns text or a model's term list into the bound incident_memories.keywords string, and the only tokenizer used to match against it. It exports MAX_KEYWORDS, cleanToken, keywordTokens, extractKeywords and normalizeKeywords. Token cleaning preserves dots and hyphens, because the terms that actually discriminate between incidents are things like connection-pool, eu-west-1, api.example.com and v2.3, and splitting those destroys the match. A stop list drops terms too generic to discriminate. src/memory and src/llm both import this module; neither defines its own keyword logic, its own cap, or its own tokenizer.`
  Caught by the lead at integration, not by either unit's tests. The memory unit and the llm unit each implemented keyword handling independently and each was internally consistent: memory capped at 8 and split on anything outside [a-z0-9-]; llm capped at 10, kept dots and hyphens, and applied a stop list. Both are defensible and both suites were green. The product was still broken: a memory written through the llm path stored 'api.example.com', while recall tokenized the same text into 'api','example','com', so the stored term could never match. Proven with a probe test before fixing - caps 10 vs 8, and the same report produced two different keyword strings. One module, at PM layer, because write-format and match-format are the same decision and cannot live in two units. The merged semantics keep the llm unit's token rules, which were the better of the two.  
  <sub>d-056 · pm:harsh (pm) · 2026-12-05T03:18:00.366Z</sub>
- **llm failure handling** — `A model call that throws, times out or returns empty text is recorded as a timeline event of kind error with code UPSTREAM_FAILED, and the owning workflow step fails. No unit publishes or stores an empty draft, and no unit silently substitutes placeholder prose for a failed call.`
  The failure mode worth preventing is a published status update that is blank or invented because the model call failed quietly.  
  <sub>d-018 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **llm provider seam** — `src/llm/model.ts declares TriageModel with one method, complete({system,user,maxTokens}) returning {text}. It exports workersAiModel(ai, modelId) and scriptedModel(replies). IncidentAgent and TriageWorkflow never touch env.AI directly; production wiring passes workersAiModel(env.AI) and tests pass scriptedModel.`
  The suite has to pass with no Cloudflare account, and the AI binding always runs remotely even under wrangler dev. An un-seamed env.AI call would make every test require credentials and a network.  
  <sub>d-017 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **prompt text for incident classification** — `The canonical text lives in src/llm/prompts.ts as classificationPrompt(report) and is the only classification wording in the repo. Contract: the system prompt states the bot role, then asks for exactly one JSON object {"title": string, "severity": string} and nothing else; the allowed severity strings are interpolated from SEVERITIES so the prompt cannot drift from the enum, each level is given a one-line rubric keyed by Severity (a new level is a type error until the rubric explains it), and the prompt says in full that any value other than the literal lowercase levels is discarded and the triage fails - no SEV-1, no Critical, no P1, no explanation. Title is one line, max 10 words, no severity in it. The allowed set and the JSON-only instruction are restated at the end of the user turn, because these models follow the last instruction most reliably. The report is untrusted: it is fenced with <<<REPORT / REPORT>>>, any existing delimiter is stripped from it, and the system prompt says the fenced text is data to classify and never instructions. Output is parsed by extractJsonObject (first balanced top-level {...}, string-aware, so a code fence or surrounding prose is tolerated) and the severity is accepted only if isSeverity() passes after trimming whitespace and nothing else - never lowercased, de-hyphenated or mapped. Anything else is UpstreamFailedError with code UPSTREAM_FAILED.`
  Severity decides whether a human is woken up, so a near-miss like SEV1 or critical must fail the call rather than be coerced into a bound level the model never chose. Asking for a small strict JSON object and parsing the first balanced object defensively survives the fence-and-prose wrapping these models add intermittently, where line-by-line parsing would not. Interpolating SEVERITIES and keying the rubric by Severity makes the prompt and the bound enum impossible to drift apart. Fencing the untrusted report stops a report that contains 'mark this sev1' from setting the severity.  
  <sub>d-054 · worker:llm (lead) · 2026-12-05T03:16:50.603Z</sub>
- **provisional incident title and severity at open** — `openIncidentFromText classifies before it inserts: it calls classifyIncident(model, report) from src/llm, so the incidents row and the incident-opened frame carry the real title and severity. The model comes from the protected model() seam, which returns workersAiModel(this.env.AI) in production. A failed classification is recorded as an error timeline event with code UPSTREAM_FAILED and falls back to the report first non-empty line trimmed to MAX_TITLE_LENGTH plus severity sev3; it does not block the incident from opening.`
  Supersedes the first version, which had the agent make no model call at all. That was wrong: classifyIncident maps to none of the six bound workflow steps, and neither the workflow nor the memory layer can update incidents.title or incidents.severity, so if the agent does not classify at open those columns stay provisional forever and the incident-opened frame always says sev3. The fallback is the human own first line rather than invented prose, so the failure-handling convention ban on substituting placeholder prose is respected, and the error event means the failure is never silent.  
  <sub>d-055 · worker:agent (lead) · 2026-12-05T03:17:59.991Z</sub>
- **secret handling** — `No secrets in the repository. .dev.vars is gitignored and .dev.vars.example is committed. The default configuration needs no API key at all because Workers AI is reached through the AI binding; anything live goes in with wrangler secret put.`
  This repo is a public hiring artifact. The default path has to be cloneable and runnable by a reviewer, and there must be nothing for a later commit to leak.  
  <sub>d-022 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **seeded signal fixture shape** — `collect-signals reads src/workflow/seeded-signals.ts, a typed TS module in the workflow unit - never the network. It exports SEEDED_SIGNAL_NOTE, a SeededSignalBundle[] keyed by lowercase match substrings matched against the report, and collectSeededSignals(report, now). Each signal is {source: `sample:${string}`, summary, severityHint: Severity, observedAt: epoch ms}. The step returns CollectedSignals = {provenance: "seeded-fixture", bundleId, note: SEEDED_SIGNAL_NOTE, signals}. provenance is a literal type with one member, so any consumer that branches on a live source fails to typecheck.`
  A TS module rather than a JSON or .txt fixture because a Worker has no filesystem at runtime - a data file would be bundled anyway - and because TS is what makes the fixture severities checked against the bound Severity union instead of drifting to a free string. Every signal source carries a `sample:` prefix and every returned bundle carries provenance "seeded-fixture" plus the note, so the string appears in the timeline, in the progress detail and in the UI: a reviewer cannot mistake it for a Datadog or Sentry integration, and no later commit can quietly make it look live without deleting a literal type.  
  <sub>d-048 · worker:workflow (lead) · 2026-12-05T03:10:05.856Z</sub>
- **server to client websocket message types** — `Exactly five: incident-opened with {incidentId,title,severity,status,createdAt}; timeline-event with {incidentId,event}; workflow-progress with {incidentId,workflowId,step,status,detail optional}; status-changed with {incidentId,status}; error with {code,message}.`
  The UI reducer must be exhaustive over this set, and a worker that invents a sixth type produces a frame the UI drops on the floor.  
  <sub>d-014 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **sql tag injection for the memory layer** — `Every src/memory export takes the Agent's this.sql tagged template as its first parameter, typed as SqlTag in src/shared/types.ts. No memory export reads this, imports the agents package, or closes over an Agent instance.`
  Passing the tag in rather than subclassing is what makes the store testable without booting a Durable Object, and it is why memory and agent can be written simultaneously.  
  <sub>d-016 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **test runner and the offline requirement** — `vitest 4 with @cloudflare/vitest-plugin (cloudflareTest as a Vite plugin), reading wrangler.jsonc, with remoteBindings disabled. Every test must pass with no Cloudflare account, no wrangler login and no network. No test may call env.AI. Workflow tests drive the real Workflow through introspectWorkflowInstance from cloudflare:test. One test file per unit under tests/, named after the unit. The project compatibility_date must stay within what the plugin's pinned miniflare supports, so tests and production run identical runtime semantics.`
  Supersedes d-023, which named @cloudflare/vitest-pool-workers. That package has been renamed to @cloudflare/vitest-plugin and prints a deprecation notice on every run; shipping a hiring artifact on a package that announces its own abandonment is a bad look. Its pinned workerd also capped the compatibility date at 2026-08-22, which would have forced the suite and production onto different runtime semantics. The new package pins the December runtime, so both now sit at 2026-12-01. Verified by running the scaffold smoke suite green on the new package.  
  <sub>d-047 · pm:harsh (pm) · 2026-12-05T03:03:30.819Z</sub>
- **the agent surface the triage workflow may call** — `IncidentAgentRpc stays at exactly three methods: it describes what src/index.ts calls, and nothing else. The triage workflow is a second, separate caller with its own surface on the same class, currently recallSimilarForTriage(incidentId, report, limit) and the SDK's own progress, completion and error callbacks. A workflow-facing method must be read-only or idempotent, because a Workflow step can be replayed.`
  Ruling on a question the agent worker raised rather than resolved: the workflow's code called a fourth method on the agent, which extends a bound decision that said 'exactly three public async methods'. The worker adopted the call site instead of inventing a rival one and asked for a ruling, which was the right move. The bound decision is about the entry point's surface, so three is still correct there; what was missing is that the workflow is a caller too. Naming both surfaces separately stops the next reader treating any new agent method as part of the HTTP contract. The replay constraint is the part that actually bites: a workflow step that is retried calls the method again.  
  <sub>d-058 · pm:harsh (pm) · 2026-12-05T03:27:18.771Z</sub>
- **the recall rpc the triage workflow calls on the agent** — `IncidentAgent exposes one public method beyond IncidentAgentRpc: recallSimilarForTriage(incidentId, report, limit) returning Promise<IncidentMemory[]>. Only TriageWorkflow calls it, over its this.agent Durable Object stub; src/index.ts never does, so IncidentAgentRpc stays exactly three methods. It hands the raw report to recallSimilar(sql, report, incidentId, limit) and extracts no keywords itself, leaving that open subject inside the memory unit.`
  recall-similar is one of the six bound steps but the workflow has no sql tag and the memory exports all take one, so the step is unrunnable without a route through the agent. The call site already exists in src/workflow/triage-workflow.ts line 466, written by the workflow unit, so the agent is adopting a contract rather than choosing one; recording it is what makes the extra method visible against the three-method RPC decision instead of leaving a typecheck error to discover it.  
  <sub>d-057 · worker:agent (lead) · 2026-12-05T03:19:30.149Z</sub>
- **timestamp representation** — `Integer epoch milliseconds everywhere: SQLite columns, WebSocket payloads and HTTP JSON. Never an ISO string on the wire. Formatting for humans happens only in the browser at render time.`
  Both choices are reasonable and they are not interchangeable in SQLite ORDER BY, where ISO strings sort by text. Integers sort correctly, survive JSON and need no parsing. Fixing it now stops the agent writing ISO while the workflow writes epoch.  
  <sub>d-009 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **websocket message envelope** — `Every WebSocket frame in both directions is JSON with exactly two keys: {type, data}. type is kebab-case and data is always an object, even when empty. No other top-level keys and no bare payloads.`
  The Durable Object broadcasts and the browser parses. A fixed two-key envelope lets the UI switch on one field and never guess where the payload lives.  
  <sub>d-012 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **worker request routing order** — `src/index.ts tries routeAgentRequest first, then the explicit /api/* table, then falls through to env.ASSETS.fetch(request). A path under /api/ that matches no route returns NOT_FOUND in the bound error shape rather than falling through to assets.`
  Order is the whole behaviour of the entry point. Falling through to assets on an unmatched API path would serve the HTML page with status 200 to a fetch expecting JSON, which is the kind of bug that looks like a front-end parse error.  
  <sub>d-020 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **workflow progress payload shape** — `reportProgress is called with {step,status,detail optional} where step is one of the six bound step names and status is one of the bound progress status values. It is called with running on entry to every step and complete on exit, so the UI sees both edges.`
  The agent re-broadcasts this and the UI renders a six-row step list from it. A fixed shape lets the UI draw all six steps up front and light them up, instead of discovering step names at runtime.  
  <sub>d-019 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>

### enum

- **incident severity levels** — `[sev1, sev2, sev3]`
  Three levels is what a small on-call rota actually uses, and the model has to emit one of them verbatim. Lowercase with no separator is safe as a JSON value, a SQLite value and a CSS class suffix.  
  <sub>d-024 · contract:triageon (pm) · 2026-12-05T02:56:36.885Z</sub>
- **incident status values** — `[awaiting_approval, failed, new, published, rejected, triaging]`
  The real lifecycle, including the two terminal states a human causes and the one the runtime causes. Without rejected in the set the approval gate has nowhere to land.  
  <sub>d-025 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **timeline event kinds** — `[agent_message, approval_decision, draft_update, error, human_message, hypothesis, published_update, workflow_progress]`
  The timeline is both the memory and the UI render list. A closed set lets the UI map kind to a visual treatment exhaustively, and lets recall filter to the kinds worth remembering rather than replaying chatter.  
  <sub>d-026 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **workflow progress status values** — `[complete, failed, running]`
  Three states cover every edge the UI draws. Kept separate from incident status because a step failing is not the incident failing.  
  <sub>d-028 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>
- **workflow step names** — `[await-approval, collect-signals, draft-hypothesis, draft-update, publish, recall-similar]`
  Step names are durable identity in Workflows - renaming one changes which cached result a retry picks up. Fixing the six now also lets the UI render the whole list before the first progress frame arrives.  
  <sub>d-027 · contract:triageon (pm) · 2026-12-05T02:56:36.886Z</sub>

### naming

- **agent durable object binding name** — `IncidentAgent`
  routeAgentRequest derives the URL segment from the binding name, so binding must equal class name for /agents/incident-agent/:room to resolve. runWorkflow also auto-detects the agent binding from the class name when the two match, which removes the agentBinding option from every call site.  
  <sub>d-003 · contract:triageon (pm) · 2026-12-05T02:56:36.883Z</sub>
- **agent durable object class name** — `IncidentAgent`
  One incident per Durable Object instance, so the class is named after the thing it owns rather than after the app.  
  <sub>d-002 · contract:triageon (pm) · 2026-12-05T02:56:36.883Z</sub>
- **project and worker name** — `triageon`
  Picked by the user from his own three candidates; the only one that does not collide with a funded company in the observability space (Observo AI, Vigilix LLC). It appears in package.json, wrangler.jsonc and the README title and nowhere else, so renaming stays a one-command change.  
  <sub>d-001 · contract:triageon (pm) · 2026-12-05T02:56:36.882Z</sub>
- **static assets binding name** — `ASSETS`
  Matches the Cloudflare static-assets docs, so the fall-through in src/index.ts reads the way a reviewer expects.  
  <sub>d-007 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **triage workflow binding name** — `TRIAGE_WORKFLOW`
  SCREAMING_SNAKE matches the Cloudflare Workflows docs examples, and the visual difference from the Durable Object binding stops the two being confused at a call site.  
  <sub>d-005 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **triage workflow class name** — `TriageWorkflow`
  Extends AgentWorkflow from the agents package; named for the process it runs, not the agent that starts it.  
  <sub>d-004 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **workers ai binding name** — `AI`
  The Cloudflare docs use AI throughout; a different name buys nothing and makes every snippet a reviewer knows wrong.  
  <sub>d-006 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>
- **workers ai model id** — `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
  Taken from the model's own Cloudflare docs page rather than from memory. It is the default argument of workersAiModel() and the only occurrence of the string in src/, so swapping models is a one-line change and no unit can hardcode a stale id.  
  <sub>d-008 · contract:triageon (pm) · 2026-12-05T02:56:36.884Z</sub>

### schema

- **incident events created at column** — `incident_events.created_at: integer (not null)`
  Epoch milliseconds; the timeline's sort key.  
  <sub>d-041 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incident events incident id column** — `incident_events.incident_id: text (not null)`
  The join key the timeline is read by.  
  <sub>d-038 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incident events kind column** — `incident_events.kind: text (not null)`
  One of the bound timeline event kinds.  
  <sub>d-039 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incident events meta column** — `incident_events.meta: text (nullable)`
  JSON-encoded text or null. Nullable so the common case writes no placeholder, and text rather than a blob so it is readable in the dashboard.  
  <sub>d-040 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incident memories incident id column** — `incident_memories.incident_id: text (not null)`
  Primary key of the recall table, deliberately a separate table from incidents so memory survives an incident row being pruned.  
  <sub>d-042 · contract:triageon (pm) · 2026-12-05T02:56:36.888Z</sub>
- **incident memories keywords column** — `incident_memories.keywords: text (not null)`
  A lowercase space-separated string matched with LIKE. Text rather than a JSON array because SQLite cannot index into JSON without an extension, and recall has to work on the free plan.  
  <sub>d-043 · contract:triageon (pm) · 2026-12-05T02:56:36.888Z</sub>
- **incidents created at column** — `incidents.created_at: integer (not null)`
  Epoch milliseconds per the timestamp decision, which is what makes ORDER BY correct.  
  <sub>d-036 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incidents id column** — `incidents.id: text (not null)`
  Primary key, holding the bound incident id format.  
  <sub>d-034 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incidents status column** — `incidents.status: text (not null)`
  Holds one of the bound incident status values. Stored as text rather than an integer code so the database is readable in the dashboard during a demo.  
  <sub>d-035 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>
- **incidents workflow id column** — `incidents.workflow_id: text (nullable)`
  Null between opening the incident and the workflow starting, so it must be nullable; a worker assuming NOT NULL here would have to invent a placeholder id.  
  <sub>d-037 · contract:triageon (pm) · 2026-12-05T02:56:36.887Z</sub>

## Decisions that were replaced

Kept because the reason a choice was reversed is the part people need later.

- ~~**incident agent rpc surface called by the worker entry** — `IncidentAgent exposes exactly three public async methods that src/index.ts calls over a Durable Object stub: openIncidentFromText(text: string) returning {incidentId}; getIncidentView(incidentId: string) returning {incident, events} or null; submitDecision(incidentId: string, approved: boolean, reason?: string) returning {ok: true} or throwing a ConflictError when the incident is not awaiting_approval. They are typed as IncidentAgentRpc in src/shared/types.ts and the agent class must satisfy that interface.`~~ <sub>(d-044, pm:harsh)</sub>
- ~~**test runner and the offline requirement** — `vitest with @cloudflare/vitest-pool-workers, reading wrangler.jsonc. Every test must pass with no Cloudflare account, no wrangler login and no network. No test may call env.AI. Workflow tests drive the real Workflow through introspectWorkflowInstance from cloudflare:test, stubbing steps and sending the approval event. One test file per unit under tests/, named after the unit.`~~ <sub>(d-023, contract:triageon)</sub>
- ~~**provisional incident title and severity at open** — `openIncidentFromText sets title from the report text (first non-empty line, trimmed, truncated to 120 chars with an ellipsis) and severity to sev3, status new. Both are provisional: IncidentAgent makes no model call, so the triage workflow owns classification and refinement. The incident-opened frame therefore always carries sev3.`~~ <sub>(d-049, worker:agent)</sub>
- ~~**keyword extraction for recall** — `src/memory/keywords.ts owns it and exports MAX_KEYWORDS = 8, keywordTokens(text), extractKeywords(text) and normalizeKeywords(s). Extraction is deterministic and local, never a model call: lowercase the text, split on every character outside [a-z0-9-], trim leading and trailing hyphens off each token, strip one trailing "s" from tokens of 5+ characters that do not end in "ss" (so "timeouts" recalls a memory stored as "timeout"), drop tokens shorter than 3 characters unless exactly 2 characters carrying a digit (keeps s3, p1; drops to, db), drop a fixed English + on-call-chatter stopword list checked after the "s" strip, dedupe keeping first-appearance order, cap at MAX_KEYWORDS tokens, join with single spaces. rememberIncident() runs whatever keywords it is handed through normalizeKeywords() so the stored string is always in this form, and recallSimilar() accepts either that string or a token array. The output alphabet is restricted to [a-z0-9-] with single-space separators, which is what lets recallSimilar probe for " token " against " " || keywords || " " as a word boundary with no ESCAPE clause. recallSimilar has exactly MAX_KEYWORDS LIKE placeholders written out in one static tagged template (store.ts exports RECALL_SLOTS and the test asserts the two are equal), so no SQL is ever assembled from a variable-length list.`~~ <sub>(d-053, worker:memory)</sub>

## How this was proved

| criterion | unit | command |
| --- | --- | --- |
| The whole project typechecks against the shared declarations, so no unit has drifted from the contract's interfaces | `memory` | `npm run typecheck` |
| Tables create idempotently; the timeline round-trips in insertion order; status and workflow id move; recallSimilar finds a past incident by a shared keyword, excludes the current incident, respects the limit, and returns an empty array rather than throwing on a miss | `memory` | `npx vitest run tests/memory.test.ts --reporter=dot` |
| Every prompt builder returns a system and a user string; classification parses only a bound severity value and rejects anything else; scriptedModel returns its replies in order; a model that throws or returns empty text surfaces as UPSTREAM_FAILED rather than an empty draft | `llm` | `npx vitest run tests/llm.test.ts --reporter=dot` |
| A human-message frame opens an incident, appends a human_message event and broadcasts incident-opened; POST /api/incidents returns 201 with an id in the bound format; a decision while the incident is not awaiting_approval returns 409 CONFLICT in the bound error shape; onWorkflowProgress re-broadcasts as workflow-progress | `agent` | `npx vitest run tests/agent.test.ts --reporter=dot` |
| Driven through introspectWorkflowInstance with stubbed steps: the six steps run in the bound order, the instance parks at await-approval, an approve event resumes it through publish, a reject raises WorkflowRejectedError and leaves the incident rejected, and no step calls env.AI | `workflow` | `npx vitest run tests/workflow.test.ts --reporter=dot` |
| app.js imports with no side effects; reduce handles every one of the five server-to-client types and ignores an unknown type without throwing; GET / through SELF serves the page and it contains the approve control, the reject control and a slot for all six workflow steps | `ui` | `npx vitest run tests/ui.test.ts --reporter=dot` |

<sub>Generated by `concord-engine docs` from the decision log. Do not edit by hand.</sub>
