# Spike: what stream-json reports per subagent (2026-12-02)

Claude Code 2.1.334. One billed session (haiku, `--max-budget-usd 0.5`), run in a scratch folder outside the repo. Field names and shapes only; no message text and no ids are recorded (ids shown as `<...>`).

```
claude -p "Use the Agent tool once with subagent_type general-purpose and model haiku to answer: what is 2+2? Then reply done." \
  --output-format stream-json --verbose --no-session-persistence --model haiku --max-budget-usd 0.5 > spike.jsonl
```

Result: 18 lines, exit 0, `total_cost_usd` 0.01246 (about 1.2 cents). The subagent made 1 model call and 0 tool uses.

## Verdict

**PRIMARY**, with one correction to the premise: per-subagent usage is NOT in subagent `assistant` messages (none are streamed, see (a)). It is in the `tool_use_result` of the parent's `tool_result` line and in the `task_notification` system line, both joined to the agent by `agentId`. Task 5 parses those two lines, not assistant messages.

**Hooks-off flag for the `get_usage` probe:** `--settings '{"disableAllHooks":true}'`. Confirmed (see "Hooks off").

## (a) Subagent assistant messages and `message.usage`

No. All 3 `assistant` lines had `parent_tool_use_id: null` (they are the parent's own turns). The subagent's own assistant turn was not emitted as an `assistant` line at all. Only the subagent's prompt appears, as a `user` line:

```json
{
	"type": "user",
	"message": { "role": "user", "content": [{ "type": "text", "text": "<prompt>" }] },
	"parent_tool_use_id": "<toolu_...>",
	"agent_id": "<17-hex>",
	"session_id": "<uuid>",
	"uuid": "<uuid>",
	"timestamp": "<iso>",
	"subagent_type": "general-purpose",
	"task_description": "<str>"
}
```

So `parent_tool_use_id` + `agent_id` exist on subagent `user` lines, but no `message.usage` for the subagent comes through assistant lines (in this run, with a single-turn subagent; a multi-turn subagent that calls tools was not tested, so assistant lines may appear there and must not be relied on).

The subagent's usage is available instead from:

1. The parent's `tool_result` user line, `tool_use_result.usage` plus `totalTokens`, `totalToolUseCount`, `totalDurationMs`, `resolvedModel`:

```json
{
	"type": "user",
	"message": {
		"role": "user",
		"content": [{ "tool_use_id": "<toolu_...>", "type": "tool_result", "content": [{ "type": "text", "text": "<...>" }] }]
	},
	"parent_tool_use_id": null,
	"session_id": "<uuid>",
	"tool_use_result": {
		"status": "completed",
		"prompt": "<str>",
		"agentId": "<17-hex>",
		"agentType": "general-purpose",
		"content": [{ "type": "text", "text": "<...>" }],
		"resolvedModel": "claude-haiku-5-5",
		"totalDurationMs": 0,
		"totalTokens": 0,
		"totalToolUseCount": 0,
		"usage": {
			"input_tokens": 0,
			"output_tokens": 0,
			"cache_creation_input_tokens": 0,
			"cache_read_input_tokens": 0,
			"output_tokens_details": { "thinking_tokens": 0 },
			"server_tool_use": { "web_search_requests": 0, "web_fetch_requests": 0 },
			"service_tier": "standard",
			"cache_creation": { "ephemeral_1h_input_tokens": 0, "ephemeral_5m_input_tokens": 0 },
			"iterations": [
				{ "input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "type": "message" }
			],
			"speed": "standard"
		},
		"canContinueAgent": true
	}
}
```

`totalTokens` equalled `input_tokens + cache_creation_input_tokens + cache_read_input_tokens(0) + output_tokens` here (2 + 32551 + 0 + 34 = 32587). It carries the model (`resolvedModel`) and the full usage split, so cost can be computed per subagent.

2. A `system` / `task_notification` line (usage is a rollup only: total, no split):

```json
{
	"type": "system",
	"subtype": "task_notification",
	"task_id": "<17-hex>",
	"run_id": "<id>",
	"tool_use_id": "<toolu_...>",
	"status": "completed",
	"output_file": "<path>/tasks/<agentId>.output",
	"summary": "<str>",
	"usage": { "total_tokens": 0, "tool_uses": 0, "duration_ms": 0 },
	"uuid": "<uuid>",
	"session_id": "<uuid>"
}
```

## (b) Joining a subagent's messages to its agent id

Verified in this run: all of these equal each other.

| Field                                                         | On which line                                                                                                                                       |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.content[].id` (the Agent `tool_use` id, `toolu_...`) | parent `assistant` line, content block `{type:"tool_use",name:"Agent"}`, `input` = `{description, subagent_type, model, prompt, run_in_background}` |
| `tool_use_id`                                                 | `system`/`task_started`, `system`/`task_notification`                                                                                               |
| `parent_tool_use_id`                                          | subagent's `user` line                                                                                                                              |
| `message.content[0].tool_use_id`                              | parent `tool_result` user line                                                                                                                      |
| `task_id`                                                     | `system`/`task_started`, `task_updated`, `task_notification`                                                                                        |
| `agent_id`                                                    | subagent's `user` line                                                                                                                              |
| `tool_use_result.agentId`                                     | parent `tool_result` user line                                                                                                                      |

Chain: `tool_use.id` == `task_started.tool_use_id` == `tool_result.tool_use_id`; and `task_started.task_id` == `user.agent_id` == `tool_use_result.agentId` == `task_notification.task_id`. The agent id is 17 lowercase hex chars (the run had one starting `ae`), the same shape as the dev-factory's `<state>/agents/<agentId>.json` (`ab04b2d39581c091e`). The key to join on is therefore `agentId` / `task_id` / `agent_id` (all the same value); the `tool_use_id` links it to the parent's Agent call, which carries the requested `subagent_type` and `model`.

`task_started` shape:

```json
{
	"type": "system",
	"subtype": "task_started",
	"task_id": "<17-hex>",
	"run_id": "<id>",
	"tool_use_id": "<toolu_...>",
	"description": "<str>",
	"subagent_type": "general-purpose",
	"is_backgrounded": false,
	"spawn_depth": 1,
	"task_type": "<str>",
	"prompt": "<str>",
	"uuid": "<uuid>",
	"session_id": "<uuid>"
}
```

`task_updated`: `{"type":"system","subtype":"task_updated","task_id":"<17-hex>","run_id":"<id>","patch":{"status":"completed","end_time":<epoch ms>}}`.

The `output_file` for a task is `<tmp>/claude-<uid>/<project-slug>/<session-uuid>/tasks/<agentId>.output`.

## (c) `rate_limit_event`

One appeared (between the subagent's prompt and `task_updated`). Full shape, values redacted:

```json
{"type":"rate_limit_event",
 "rate_limit_info":{"status":"allowed","resetsAt":<epoch s>,"rateLimitType":"five_hour",
   "overageStatus":"rejected","overageDisabledReason":"<str>","isUsingOverage":false,
   "unifiedWindows":{
     "five_hour":{"utilization":<0..1 float>,"resetsAt":<epoch s>,"status":"allowed"},
     "seven_day":{"utilization":<0..1 float>,"resetsAt":<epoch s>,"status":"allowed"}}},
 "uuid":"<uuid>","session_id":"<uuid>","written_at":"<iso>"}
```

Note: `utilization` here is a 0..1 fraction (0.15), while `get_usage` returns percent (`utilization` 16, `utilization_precise` 15.5) with ISO `resets_at`. Do not mix the two scales.

## (d) The `result` line

```json
{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","terminal_reason":"completed",
 "num_turns":2,"duration_ms":0,"duration_api_ms":0,"total_cost_usd":0.0125,"session_id":"<uuid>","uuid":"<uuid>",
 "result":"<str>",
 "usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0,
   "output_tokens_details":{"thinking_tokens":0},"server_tool_use":{...},"service_tier":"standard","cache_creation":{...},"iterations":[...]},
 "modelUsage":{"<model id>":{"inputTokens":0,"outputTokens":0,"cacheReadInputTokens":0,"cacheCreationInputTokens":0,
   "webSearchRequests":0,"costUSD":0.0125,"contextWindow":0,"maxOutputTokens":0,"thinkingTokens":0,
   "cacheCreationEphemeral5mInputTokens":0,"cacheCreationEphemeral1hInputTokens":0,"canonicalModel":"<str>","provider":"<str>","costBasis":"<str>"}},
 "model_usage_since_last_result":{"<same shape as modelUsage>"},
 "subagent_stats":{"spawned":1,"requested":{"background":0,"foreground":1,"unset":0},"started_in_background":0,
   "max_depth":1,"spawned_by_subagents":0,"completed":1,"failed":0,"killed":{"parent":0,"user":0,"system":0},
   "refused":{"depth_limit":0,"concurrency_limit":0,"budget":0},"by_type":{"general-purpose":1}},
 "permission_denials":[],"safety_stops":0,"fast_mode_state":"<str>","fast_mode_disabled_reason":"<str>"}
```

Findings that matter for attribution:

-   `total_cost_usd` (0.01246) equals `modelUsage[model].costUSD`: the cost of the WHOLE session, subagent included. It is keyed by model, not by agent. Here parent and subagent were both haiku, so one key.
-   `modelUsage` includes the subagent: `cacheCreationInputTokens` 70984 = parent 38433 (1h) + subagent 32551 (5m).
-   Top-level `result.usage` does NOT include the subagent: its `cache_creation_input_tokens` was 38433 (parent only) and `iterations` lists only the last parent message. Use `modelUsage`, not `usage`, for session totals.
-   Per-subagent cost is not reported; compute it from `tool_use_result.usage` and `resolvedModel` against a price table, or use the share `totalTokens / sum` of the session total.
-   `subagent_stats` gives counts and by-type counts only, no tokens.

## Hooks off (get_usage probe)

Probe: `docs/investigations/2026-12-02-get-usage-probe.mjs`, adapted to append extra CLI args from an env var (no model call is made).

| Run                                     | `hook_started` / `hook_response` lines before the `control_response` |
| --------------------------------------- | -------------------------------------------------------------------- |
| baseline                                | 2 `hook_started`, 2 `hook_response` (`SessionStart:startup`)         |
| `--settings '{"disableAllHooks":true}'` | none                                                                 |

The first thing tried worked, so no further search of `claude --help` or the binary was needed. The `get_usage` response was identical in both runs and carries `subtype`, `subscription_type`, `rate_limits_available`, `rate_limits`, `session`. In `rate_limits`, the `five_hour` and `seven_day` entries have `utilization` (percent, integer), `utilization_precise`, `resets_at` (ISO), and null dollar/lock fields; many other keys are null or promo-specific and not to be relied on. `session` has `total_cost_usd`, `total_api_duration_ms`, `total_duration_ms`, `total_lines_added`, `total_lines_removed`, `model_usage`.

## Limits of this spike

-   One single-turn subagent in the foreground. A multi-turn subagent (with tool calls) may stream `assistant` lines with `parent_tool_use_id`; not tested. Do not depend on them; the `tool_result`/`task_notification` route works either way.
-   A background subagent (`run_in_background: true`) was not tested; its usage would arrive on a later `task_notification` and its `tool_use_result` is likely just an async-launch stub. Confirm before relying on it.
-   Two parallel subagents of different models were not tested; the mapping by `agentId` should hold.

## Multi-turn subagents (final review C2)

The first spike used a one-turn subagent, so it could not tell whether `tool_use_result.usage` and `totalTokens` cover the whole subagent or only its last turn. A second billed session (Claude Code 2.1.334, haiku, `--max-budget-usd 1`, a scratch folder, run once) dispatched one foreground subagent told to read three files one at a time and reply DONE:

```
claude -p "Use the Agent tool exactly once ... read a.txt, b.txt and c.txt one at a time ... then reply DONE ..." \
  --output-format stream-json --verbose --no-session-persistence --model haiku --max-budget-usd 1 --allowedTools "Read,Agent"
```

Result: 27 lines, exit 0, `total_cost_usd` 0.01506. The subagent made 4 model calls (3 Read calls, then DONE).

**Verdict: `tool_use_result.usage`, `totalTokens` and `task_notification.usage.total_tokens` are the subagent's last turn only.** None of them is cumulative. A cumulative per-agent figure exists, but only by adding things up:

| Source                                                                      | input | output | cacheRead | cacheWrite | Note                                                                   |
| --------------------------------------------------------------------------- | ----: | -----: | --------: | ---------: | ---------------------------------------------------------------------- |
| `modelUsage` (whole session)                                                |    12 |    955 |   165,530 |     80,233 | `costUSD` = `total_cost_usd` = 0.015055                                |
| `result.usage` (the orchestrator, cumulative)                               |     4 |    445 |    50,226 |     38,564 | equals the orchestrator's 2 streamed messages for input and cache      |
| `modelUsage` minus `result.usage` (= the subagent, cumulative)              |     8 |    510 |   115,304 |     41,669 | exact for one subagent                                                 |
| the subagent's streamed `assistant` lines, deduplicated by `message.id` (3) |     6 |     34 |    73,832 |     41,472 | the first 3 turns; output counted before the reply finished            |
| `tool_use_result.usage` (the final turn, not streamed)                      |     2 |      5 |    41,472 |        197 | `totalTokens` 41,676 = these four added                                |
| streamed lines + final turn                                                 |     8 |     39 |   115,304 |     41,669 | input and cache exact; output far too low                              |
| `task_notification.usage.total_tokens`                                      |       |        |           |            | 41,676: the same last-turn figure, not cumulative                      |
| `task_progress.usage.total_tokens` (3 lines, new in this run)               |       |        |           |            | 32,818, 41,320, 41,513: each the latest turn's context, not cumulative |

Findings:

-   **A multi-turn subagent's turns do stream** as `assistant` lines with `parent_tool_use_id` (the Agent call) and `agent_id` (the agent id), each with `message.usage`, every turn but the last. The last turn is not streamed; it is in `tool_use_result.usage`. The orchestrator's own turns stream with `parent_tool_use_id: null`, and one message can appear on several lines (a thinking block and a tool_use block share one `message.id` and one usage), so lines are deduplicated by `message.id`.
-   **Streamed output tokens are a snapshot taken before the reply finished** (the orchestrator streamed 8 output tokens against 445 in `result.usage`; the subagent 39 against 510). Input and cache figures are exact.
-   **`result.usage` is the orchestrator's cumulative use** (the main thread, every model call), not the last message. So `modelUsage` minus `result.usage` is what all subagents used together, exactly, per model.
-   `modelUsage.costUSD` is priced with the 1-hour cache write at twice the input price (here 38,564 of the 80,233 written tokens were 1-hour writes, the orchestrator's); the price table prices every write at the 5-minute price, so the ledger's figures differ from `total_cost_usd` by that, and the signed reconcile record carries the difference.

What the ledger does with it (`scripts/usage-ledger.mjs`):

-   The orchestrator record is `result.usage` (exact). Per model, what `modelUsage` has beyond the orchestrator is split across the subagents of that model, per token kind, in proportion to each agent's streamed turns plus its final turn (a background agent with nothing streamed: its notification total). One subagent on a model gets the remainder exactly; two or more share it, and their records are marked `approx`. The records add up to `total_cost_usd` within $0.01, with the signed reconcile record as before.
-   The live pass spend (`pass-spend.json`, before the result line exists) is every streamed message, the orchestrator's and the subagents', deduplicated by `message.id` and priced, plus each finished subagent's final turn. It errs low: streamed output tokens are counted before the reply finished.
-   Not tested: a background subagent's streamed lines (assumed to stream the same way, joined by `agent_id`), and parallel subagents of different models.
