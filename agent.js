// SiteDoctor: an LLM agent that audits a web page (speed, accessibility, basics) by calling tools,
// fully traced with Sentry Agent Tracing (gen_ai.invoke_agent / gen_ai.chat / gen_ai.execute_tool spans).
import * as Sentry from "@sentry/node";
import { fetchPage, analyzeHtml, checkHeaders, checkLinks } from "./tools.js";

const DSN = process.env.SENTRY_DSN; // from .env (node --env-file=.env), never committed
Sentry.init({ dsn: DSN, tracesSampleRate: 1.0, sendDefaultPii: false, environment: process.env.SD_ENV || "local", release: "sitedoctor@1.0.0" });

const AGENT = "SiteDoctor";
const KEY = process.env.GEMINI_API_KEY || process.env.SD_LLM_KEY || ""; // free Gemini API key from Google AI Studio (set in the shell, never committed)
const MODEL = process.env.SD_MODEL || (KEY ? "gemini-2.5-flash-lite" : "openai");
const LLM_URL = process.env.SD_LLM_URL || (KEY ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions" : "https://text.pollinations.ai/openai"); // OpenAI-compatible endpoints
const MODE = process.env.SD_MODE || "lean"; // "naive" = feed raw HTML back to the model (v1); "lean" = summaries only (v2)
const MAX_STEPS = 8;

const TOOLS = [
  { name: "fetch_page", description: "Download the page. Args: {url}. Stores the HTML internally.", fn: null },
  { name: "analyze_html", description: "Accessibility/SEO/perf markup checks on the last fetched HTML. Args: {}", fn: null },
  { name: "check_headers", description: "Compression, caching and security headers of the last fetched page. Args: {}", fn: null },
  { name: "check_links", description: "HEAD-check up to 8 links from the last fetched HTML. Args: {}", fn: null },
];

const SYSTEM = `You are SiteDoctor, a web performance and accessibility auditor. Use tools to inspect a page, then write a short prioritized report.
Reply with ONLY one JSON object per turn, no prose, no code fences:
  {"tool":"<name>","args":{...}}   to call a tool, or
  {"final":"<markdown report: max 8 bullets, each = problem, why it matters, concrete fix>"}  when done.
Tools: ${TOOLS.map((t) => `${t.name} - ${t.description}`).join("; ")}.
Always call fetch_page first, then at least analyze_html and check_headers. Only report facts present in tool results.`;

async function llm(messages, step) {
  // This free endpoint answers role:"system" (and a temperature param) with a misleading 400 "Invalid model or alias" - found via the failed chat span - so the instructions are folded into the first user turn.
  const reqMessages = KEY || process.env.SD_LLM_URL ? [{ role: "system", content: SYSTEM }, ...messages] : messages.map((m, i) => (i === 0 ? { ...m, content: `${SYSTEM}\n\n---\n${m.content}` } : m));
  return Sentry.startSpan({
    name: `chat ${MODEL}`,
    attributes: {
      "sentry.op": "gen_ai.chat", "gen_ai.operation.name": "chat", "gen_ai.provider.name": KEY ? "gcp.gemini" : (process.env.SD_LLM_URL ? "llama.cpp" : "pollinations"),
      "gen_ai.request.model": MODEL, "gen_ai.agent.name": AGENT,
      "gen_ai.system_instructions": SYSTEM,
      "gen_ai.tool.definitions": JSON.stringify(TOOLS.map(({ name, description }) => ({ name, description }))),
      "gen_ai.input.messages": JSON.stringify(reqMessages.map((m) => ({ role: m.role, parts: [{ type: "text", content: m.content.slice(0, 4000) }] }))),
      "sd.step": step, "sd.mode": MODE, "gen_ai.conversation.id": CONV.id, // Fix 7: without this on the chat span, the Transcript view was empty
    },
  }, async (span) => {
    // The free endpoint allows ~1 reply / 45 s per network: wait for the advertised retry window instead of failing.
    let res, waited = 0;
    for (let tries = 0; tries < 4; tries++) {
      res = await fetch(LLM_URL, {
        method: "POST", headers: { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) },
        body: JSON.stringify({ model: MODEL, messages: reqMessages }),
        signal: AbortSignal.timeout(600000),
      });
      if (res.status !== 402 && res.status !== 429) break;
      const body = await res.text();
      const secs = Number((body.match(/Retry after (\d+)s/) || [])[1] || 45) + 2;
      waited += secs * 1000; span.setAttribute("sd.rate_limit_wait_ms", waited);
      await new Promise((r) => setTimeout(r, secs * 1000));
    }
    if (!res.ok) { span.setStatus({ code: 2, message: `llm http ${res.status}` }); span.setAttribute("error.type", `http_${res.status}`); throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0,200)}`); }
    const j = await res.json();
    const text = j.choices?.[0]?.message?.content ?? "";
    span.setAttribute("gen_ai.response.model", (j.model || MODEL).split("/").pop().replace(/\.gguf$/, ""));
    if (j.id) span.setAttribute("gen_ai.response.id", j.id);
    span.setAttribute("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]));
    span.setAttribute("gen_ai.response.finish_reasons", JSON.stringify([j.choices?.[0]?.finish_reason || "stop"]));
    span.setAttribute("gen_ai.usage.input_tokens", j.usage?.prompt_tokens ?? 0);
    span.setAttribute("gen_ai.usage.output_tokens", j.usage?.completion_tokens ?? 0);
    if (j.timings) { // llama.cpp server timings: where the latency actually goes on a CPU-only box
      span.setAttribute("llamacpp.prompt_ms", Math.round(j.timings.prompt_ms)); span.setAttribute("llamacpp.predicted_ms", Math.round(j.timings.predicted_ms));
      span.setAttribute("llamacpp.prompt_n", j.timings.prompt_n); span.setAttribute("llamacpp.cache_n", j.timings.cache_n ?? 0);
      span.setAttribute("llamacpp.gen_tokens_per_s", Number(j.timings.predicted_per_second.toFixed(2)));
    }
    const cached = j.usage?.prompt_tokens_details?.cached_tokens;
    if (cached) span.setAttribute("gen_ai.usage.cache_read.input_tokens", cached);
    return { text, usage: j.usage || {} };
  });
}

const CONV = { id: "" };
const GUARDS = process.env.SD_GUARDS !== "0"; // v3 fixes found via Sentry traces (set SD_GUARDS=0 to reproduce v2)
const REQUIRED = ["fetch_page", "analyze_html", "check_headers"];
const COMPACT_FINAL = process.env.SD_COMPACT !== "0"; // v4: once evidence is complete, write the report from a fresh, short context

const FINDINGS = process.env.SD_FINDINGS !== "0";
function span_attr(span, k, v) { try { span.setAttribute(k, v); } catch {} }
function findings(results) {
  const j = (k) => { try { return JSON.parse(results[k] || "{}"); } catch { return {}; } };
  const p = j("fetch_page"), a = j("analyze_html"), h = j("check_headers"), out = [];
  if (p.loadMs > 1500) out.push(`HTML took ${p.loadMs} ms to download (${p.bytes} bytes)`);
  if (a.hasLang === false) out.push("<html> has no lang attribute");
  if (a.hasTitle === false) out.push("page has no <title>");
  if (a.hasMetaDescription === false) out.push("no meta description");
  if (a.hasViewport === false) out.push("no viewport meta tag (bad on mobile)");
  if (a.imagesWithoutAlt) out.push(`${a.imagesWithoutAlt} of ${a.images} images have no alt text`);
  if (a.imagesWithoutLazy > 3) out.push(`${a.imagesWithoutLazy} images are not lazy-loaded`);
  if (a.imagesWithoutDimensions) out.push(`${a.imagesWithoutDimensions} images have no width/height (layout shift)`);
  if (a.renderBlockingScripts) out.push(`${a.renderBlockingScripts} render-blocking <script src> without async/defer`);
  if (a.h1Count === 0) out.push("page has no <h1>");
  if (a.h1Count > 1) out.push(`page has ${a.h1Count} <h1> elements`);
  if (a.linksWithoutText) out.push(`${a.linksWithoutText} links have no text`);
  if (a.buttonsWithoutLabel) out.push(`${a.buttonsWithoutLabel} buttons have no label`);
  if (a.formInputsWithoutLabel) out.push(`${a.formInputsWithoutLabel} form inputs have no label`);
  if (h.compression === "none") out.push("HTML is not compressed (no gzip/br)");
  if (h.cacheControl === "missing") out.push("no Cache-Control header");
  if (h.hsts === false) out.push("no Strict-Transport-Security header");
  if (h.csp === false) out.push("no Content-Security-Policy header");
  if (h.xContentTypeOptions === false) out.push("no X-Content-Type-Options header");
  return out.length ? out : ["no problems found by the checks"];
}

function parseAction(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no JSON object in model reply");
  try { return JSON.parse(m[0]); }
  catch (e) {
    if (!GUARDS) throw e;
    // Fix 2: the 1.5B model often writes {"tool":"analyze_html","args":{"html":htmlStored}} - invalid JSON, but the intent is clear.
    // Only fetch_page takes an argument, so salvage the tool name (and url) instead of burning a retry.
    const tool = (m[0].match(/"tool"\s*:\s*"([a-z_]+)"/) || [])[1];
    if (tool) { const url = (m[0].match(/"url"\s*:\s*"([^"]+)"/) || [])[1]; return { tool, args: url ? { url } : {}, salvaged: true }; }
    const fin = (m[0].match(/"final"\s*:\s*"([\s\S]*)"\s*\}?\s*$/) || [])[1];
    if (fin) return { final: fin.replace(/\\n/g, "\n"), salvaged: true };
    throw e;
  }
}

async function runTool(name, args, state) {
  return Sentry.startSpan({
    name: `execute_tool ${name}`,
    attributes: {
      "sentry.op": "gen_ai.execute_tool", "gen_ai.operation.name": "execute_tool", "gen_ai.agent.name": AGENT,
      "gen_ai.tool.name": name, "gen_ai.tool.description": TOOLS.find((t) => t.name === name)?.description || "unknown tool",
      "gen_ai.tool.call.arguments": JSON.stringify(args), "gen_ai.conversation.id": CONV.id,
    },
  }, async (span) => {
    try {
      let out;
      if (name === "fetch_page") {
        const r = await fetchPage(args);
        state.page = r;
        out = MODE === "naive" ? r : { status: r.status, finalUrl: r.finalUrl, bytes: r.bytes, loadMs: r.ttfbPlusBodyMs, htmlStored: true };
      } else {
        if (!state.page) throw new Error("no page fetched yet - call fetch_page first");
        if (name === "analyze_html") out = analyzeHtml({ html: state.page.html });
        else if (name === "check_headers") out = checkHeaders({ headers: state.page.headers });
        else if (name === "check_links") out = await checkLinks({ html: state.page.html, baseUrl: state.page.finalUrl });
        else throw new Error(`unknown tool: ${name}`);
      }
      const s = JSON.stringify(out);
      span.setAttribute("gen_ai.tool.call.result", s.slice(0, 2000));
      span.setAttribute("sd.result_bytes", s.length);
      return s;
    } catch (e) {
      span.setStatus({ code: 2, message: e.message });
      span.setAttribute("error.type", e.name || "Error");
      span.setAttribute("sentry.status.message", e.message);
      Sentry.captureException(e);
      return JSON.stringify({ error: e.message });
    }
  });
}

export async function audit(url) {
  const state = {}; const totals = { in: 0, out: 0, llmCalls: 0, toolCalls: 0, retries: 0 };
  const started = Date.now();
  const messages = [{ role: "user", content: `Audit this page: ${url}` }];
  const report = await Sentry.startSpan({
    name: `invoke_agent ${AGENT}`,
    attributes: {
      "sentry.op": "gen_ai.invoke_agent", "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": AGENT,
      "gen_ai.conversation.id": (CONV.id = `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 8)}`),
      "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: messages[0].content }] }]),
      "sd.target_url": url, "sd.mode": MODE,
    },
  }, async (root) => {
    let final = null;
    for (let step = 1; step <= MAX_STEPS && !final; step++) {
      let reply, action;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          reply = await llm(messages, step);
          totals.llmCalls++; totals.in += reply.usage.prompt_tokens || 0; totals.out += reply.usage.completion_tokens || 0;
          action = parseAction(reply.text); break;
        } catch (e) {
          totals.retries++; Sentry.captureException(e, { tags: { stage: "llm_or_parse", step } });
          if (attempt === 2 || /exceed_context_size/.test(e.message)) throw e; // a too-long prompt will not fit on retry either
          if (reply) messages.push({ role: "assistant", content: reply.text }, { role: "user", content: "Invalid reply. Respond with ONE JSON object only." });
        }
      }
      messages.push({ role: "assistant", content: reply.text });
      if (process.env.SD_DEBUG) console.error(`step ${step}:`, reply.text.replace(/\s+/g, " ").slice(0, 160));
      if (action.salvaged) { totals.salvaged = (totals.salvaged || 0) + 1; Sentry.addBreadcrumb({ category: "agent", message: `salvaged malformed reply at step ${step}` }); }
      const missing = REQUIRED.filter((t) => !state.done?.has(t));
      if (action.final && GUARDS && missing.length) { // Fix 3a: no report before the required evidence exists
        totals.blockedFinals = (totals.blockedFinals || 0) + 1;
        messages.push({ role: "user", content: `Not yet. You must call ${missing[0]} before the final report. Reply {"tool":"${missing[0]}","args":{}}` });
        continue;
      }
      if (action.final) { final = action.final; break; }
      if (action.tool && GUARDS && state.done?.has(action.tool)) { // Fix 3b: repeated tool call loop -> point at the next useful step
        totals.repeats = (totals.repeats || 0) + 1;
        const next = missing[0];
        messages.push({ role: "user", content: `You already called ${action.tool}; its result is above. ${next ? `Next call {"tool":"${next}","args":{}}.` : "All checks done: reply now with {\"final\":\"...\"}."}` });
        continue;
      }
      if (action.tool && GUARDS && action.tool !== "fetch_page" && !state.page) {
        // Fix 5: the model kept writing {"tool":"analyze_html","args":{"html":fetch_page(url)}} and never fetched the page,
        // so every tool span errored ("no page fetched yet") until the step limit. Run the precondition ourselves.
        totals.toolCalls++; totals.autoFetch = 1;
        const pre = await runTool("fetch_page", { url }, state);
        if (!/^\{"error"/.test(pre)) { (state.done ||= new Set()).add("fetch_page"); (state.results ||= {}).fetch_page = pre; }
        messages.push({ role: "user", content: `(fetch_page was run for you) Tool result for fetch_page: ${pre}` });
      }
      if (action.tool) {
        totals.toolCalls++;
        const result = await runTool(action.tool, action.args || {}, state);
        if (!/^\{"error"/.test(result)) { (state.done ||= new Set()).add(action.tool); (state.results ||= {})[action.tool] = result; }
        if (GUARDS && COMPACT_FINAL && REQUIRED.every((t) => state.done.has(t))) {
          // Fix 4: traces showed every "final" only described the LAST tool result and each extra turn re-sent the whole history.
          // Now the report is written in one call that sees only the collected facts.
          // Fix 6 (v5): traces showed the model reading "linksWithoutText: 0" as "no links with text". Turn raw counters into
          // plain-language findings in code, so the model only has to prioritize and explain them.
          const facts = FINDINGS ? findings(state.results).map((f) => `- ${f}`).join("\n") : Object.entries(state.results).map(([k, v]) => `${k}: ${v}`).join("\n");
          span_attr(root, "sd.findings_mode", FINDINGS);
          const r = await llm([{ role: "user", content: `Audit facts for ${url}:\n${facts}\n\nWrite the final report now: one bullet per finding above (most important first), each = problem, why it matters, concrete fix. Do not add findings that are not listed. Reply {"final":"..."}` }], step + 1);
          totals.llmCalls++; totals.in += r.usage.prompt_tokens || 0; totals.out += r.usage.completion_tokens || 0;
          let a = null; try { a = parseAction(r.text); } catch {}
          if (a?.final) final = a.final;
          else { // Fix 8: on gnu.org the "final" call answered with another tool call; never ship that as the report
            root.setAttribute("sd.final_fallback", true);
            final = FINDINGS ? findings(state.results).map((f) => `- ${f}`).join("\n") : r.text;
          }
          root.setAttribute("sd.compact_final", true);
          break;
        }
        messages.push({ role: "user", content: `Tool result for ${action.tool}: ${result}` });
      } else messages.push({ role: "user", content: "Reply must contain either tool or final." });
    }
    if (!final) { final = "(agent hit the step limit without a final report)"; root.setAttribute("sd.step_limit_hit", true); }
    root.setAttribute("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: String(final) }] }]));
    root.setAttribute("gen_ai.usage.input_tokens", totals.in);
    root.setAttribute("gen_ai.usage.output_tokens", totals.out);
    root.setAttribute("sd.llm_calls", totals.llmCalls); root.setAttribute("sd.tool_calls", totals.toolCalls); root.setAttribute("sd.retries", totals.retries);
    root.setAttribute("sd.salvaged", totals.salvaged || 0); root.setAttribute("sd.repeats", totals.repeats || 0); root.setAttribute("sd.blocked_finals", totals.blockedFinals || 0); root.setAttribute("sd.guards", GUARDS); root.setAttribute("sd.auto_fetch", !!totals.autoFetch);
    return final;
  });
  return { report, totals, ms: Date.now() - started };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.argv[2];
  if (!url) { console.error("usage: node agent.js <url>"); process.exit(1); }
  const r = await audit(url);
  console.log(r.report); console.error(JSON.stringify({ mode: MODE, ...r.totals, ms: r.ms }));
  await Sentry.flush(5000);
}
