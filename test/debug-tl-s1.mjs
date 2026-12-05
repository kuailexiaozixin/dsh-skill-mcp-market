import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { makeCache, searchSkills } from "../src/sources.js";
import { safeTempDir } from "../src/home.js";

const dir = mkdtempSync(path.join(safeTempDir(), "dsh-tl-debug-"));
const cache = makeCache(dir);
console.log("dir=", dir);

console.log("t=0ms calling searchSkills (S1 shape: query='', skills.sh)");
const t0 = Date.now();
let settled = false;
const timer = setTimeout(() => {
  if (!settled) {
    console.log("HUNG at", Date.now() - t0, "ms — killing after 90s");
    process.exit(2);
  }
}, 90_000);
try {
  const r = await searchSkills({ query: "", source: "skills.sh", page: 1, pageSize: 24, cache, budgetMs: 15000 });
  settled = true;
  clearTimeout(timer);
  console.log("DONE at", Date.now() - t0, "ms total=", r.total, "items=", r.items.length, "hint=", String(r.hint || "").slice(0, 160));
} catch (e) {
  settled = true;
  clearTimeout(timer);
  console.log("THREW at", Date.now() - t0, "ms:", e.message.slice(0, 200));
}
process.exit(0);
