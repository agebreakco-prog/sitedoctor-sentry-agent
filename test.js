import assert from "node:assert";
import { analyzeHtml, checkHeaders } from "./tools.js";
const a = analyzeHtml({ html: '<html><title>x</title><img src=a.png><img src=b.png alt="b" loading="lazy" width=1 height=1><script src=x.js></script><script src=y.js defer></script><h1>t</h1>' });
assert.equal(a.images, 2); assert.equal(a.imagesWithoutAlt, 1); assert.equal(a.renderBlockingScripts, 1); assert.equal(a.hasLang, false); assert.equal(a.hasTitle, true);
assert.equal(checkHeaders({ headers: { "content-encoding": "br" } }).compression, "br");
console.log("tools ok");
