// TEST HELPER ONLY (not used for the contest entry): scripted OpenAI-compatible server to verify the Sentry span plumbing offline.
import http from "node:http";
let n = 0;
http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
    const body = JSON.parse(b); const last = body.messages.at(-1).content; n++;
    const script = [{ tool: "fetch_page", args: { url: "https://example.com" } }, { tool: "analyze_html", args: {} }, { tool: "check_headers", args: {} }, { final: "- mock report" }];
    const i = (body.messages.filter((m) => m.role === "assistant").length);
    const content = JSON.stringify(script[Math.min(i, 3)]);
    const pt = JSON.stringify(body).length / 4 | 0;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "mock" + n, model: "mock-1", choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: pt, completion_tokens: content.length / 4 | 0 } }));
  });
}).listen(8099, () => console.log("mock on 8099"));
