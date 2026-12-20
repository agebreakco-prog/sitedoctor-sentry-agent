// Deterministic tools the agent can call. Each is plain code; the agent decides when to use them.
export async function fetchPage({ url }) {
  const t0 = Date.now();
  const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "SiteDoctorAgent/1.0 (+audit bot)", "accept-encoding": "gzip, br" }, signal: AbortSignal.timeout(15000) });
  const html = await res.text();
  const headers = Object.fromEntries(res.headers.entries());
  return { status: res.status, finalUrl: res.url, ttfbPlusBodyMs: Date.now() - t0, bytes: Buffer.byteLength(html), headers, html };
}

export function analyzeHtml({ html }) {
  const count = (re) => (html.match(re) || []).length;
  const imgs = html.match(/<img\b[^>]*>/gi) || [];
  const scripts = html.match(/<script\b[^>]*>/gi) || [];
  return {
    hasLang: /<html[^>]*\blang=/i.test(html),
    hasTitle: /<title>[^<]+<\/title>/i.test(html),
    hasMetaDescription: /<meta[^>]+name=["']description["']/i.test(html),
    hasViewport: /<meta[^>]+name=["']viewport["']/i.test(html),
    images: imgs.length,
    imagesWithoutAlt: imgs.filter((i) => !/\balt=/i.test(i)).length,
    imagesWithoutLazy: imgs.filter((i) => !/loading=["']lazy/i.test(i)).length,
    imagesWithoutDimensions: imgs.filter((i) => !(/\bwidth=/i.test(i) && /\bheight=/i.test(i))).length,
    scripts: scripts.length,
    renderBlockingScripts: scripts.filter((s) => /\bsrc=/i.test(s) && !/\b(async|defer|type=["']module)/i.test(s)).length,
    inlineStyleBlocks: count(/<style\b/gi),
    h1Count: count(/<h1\b/gi),
    linksWithoutText: count(/<a\b[^>]*>\s*<\/a>/gi),
    buttonsWithoutLabel: count(/<button\b[^>]*>\s*<\/button>/gi),
    formInputsWithoutLabel: (html.match(/<input\b[^>]*>/gi) || []).filter((i) => !/type=["']?(hidden|submit|button)/i.test(i) && !/aria-label|id=/i.test(i)).length,
  };
}

export function checkHeaders({ headers }) {
  const h = (k) => headers[k.toLowerCase()];
  return {
    compression: h("content-encoding") || "none",
    cacheControl: h("cache-control") || "missing",
    hsts: !!h("strict-transport-security"),
    csp: !!h("content-security-policy"),
    xContentTypeOptions: !!h("x-content-type-options"),
    server: h("server") || "unknown",
  };
}

export async function checkLinks({ html, baseUrl }) {
  const hrefs = [...html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)].map((m) => m[1]).filter((u) => !u.startsWith("mailto:") && !u.startsWith("javascript:") && !u.startsWith("tel:"));
  const abs = [...new Set(hrefs.map((u) => { try { return new URL(u, baseUrl).href; } catch { return null; } }).filter(Boolean))].slice(0, 8);
  const results = await Promise.all(abs.map(async (u) => {
    try { const r = await fetch(u, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(6000) }); return { url: u, status: r.status }; }
    catch (e) { return { url: u, status: "error", error: e.name }; }
  }));
  return { checked: results.length, broken: results.filter((r) => r.status === "error" || r.status >= 400) };
}
