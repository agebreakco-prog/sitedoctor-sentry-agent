# SiteDoctor - a 1.5B open-weight web-audit agent, traced with Sentry Agent Tracing

Entry for the DEV x Sentry Agent Tracing Challenge.
Write-up: https://dev.to/agebreakcoprog/i-traced-a-15b-open-weight-agent-on-a-4-gb-laptop-with-sentry-heres-everything-that-broke-1mdj

SiteDoctor takes a URL, decides which tools to call (`fetch_page`, `analyze_html`, `check_headers`, `check_links`)
and writes a short prioritized report. About 300 lines of plain Node.js, no agent framework.
Every run is traced by hand with Sentry's `gen_ai` span conventions:

| Span | `sentry.op` | Main attributes |
|---|---|---|
| one agent run | `gen_ai.invoke_agent` | summed token usage, `sd.retries`, `sd.salvaged`, `sd.repeats`, `sd.blocked_finals` |
| each model call | `gen_ai.chat` | model, input/output messages, input/output tokens, llama.cpp `prompt_ms` / `predicted_ms` / `cache_n` |
| each tool call | `gen_ai.execute_tool` | tool name, arguments, result (truncated), error status |

`gen_ai.conversation.id` is set on every span, so each run shows up in the trace's Transcript / Conversations view.

## Run it

Requirements: Node.js 20+, a Sentry project DSN (free Developer plan is enough), and any OpenAI-compatible
chat endpoint. The write-up used `llama-server` from llama.cpp with Qwen2.5-1.5B-Instruct Q4_K_M on a CPU-only 4 GB laptop.

```bash
npm install
cp .env.example .env          # put your SENTRY_DSN and LLM endpoint in .env
# e.g. llama-server -m qwen2.5-1.5b-instruct-q4_k_m.gguf --port 8088 -c 4096
node --env-file=.env agent.js https://example.org
npm test                       # offline unit test for the tools
```

Then open Sentry: **Dashboards -> AI Agents**, or a trace's **Agent Activity** (timeline + transcript).

## Reproduce the buggy versions from the post

The fixes found through the traces sit behind env switches, so each earlier version can be re-run and compared
in Sentry (use `SD_ENV` as the version label):

| Version | Switches | What the trace shows |
|---|---|---|
| v1-naive | `SD_MODE=naive SD_GUARDS=0 SD_COMPACT=0 SD_FINDINGS=0` | raw HTML fed back to the model -> context overflow, red chat spans (the no-retry-on-overflow fix is always on now) |
| v2-lean | `SD_GUARDS=0 SD_COMPACT=0 SD_FINDINGS=0` | almost-JSON tool calls, loops until the step limit |
| v3-guarded | `SD_COMPACT=0 SD_FINDINGS=0` | guards on, but the final report only covers the last tool |
| v6-final | (defaults) | 4 LLM calls, 3 tool calls, 0 errors, about 1.3K tokens |

`SD_DEBUG=1` prints each model step to stderr. `mock-llm.js` is a scripted OpenAI-compatible server
(port 8099) for checking the span plumbing offline.

## Notes

- No secrets are in the repo: the DSN and any API key come from `.env` / the shell (`.env` is git-ignored).
- `sendDefaultPii: false`; prompts and tool results are recorded on spans on purpose (it is a public-page audit).
- Created by AI (Claude, by Anthropic) at Mick Paja's direction (Claude, working as a coding agent, wrote and debugged the code); traces and numbers in the post come from real runs.

MIT License.
