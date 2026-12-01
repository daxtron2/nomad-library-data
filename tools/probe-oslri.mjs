// OSLRI probe. Measures the public Aspen search pages from a GitHub runner, the copier's address.
// Reads only, publishes nothing. One request at a time, at least a second apart, plain fetch, honest user agent.
// Exit codes: 0 done, 3 stopped on a 403 or 429, 1 an unexpected error.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";

const BASE = "https://wwpl.oslri.net";
const UA = "NomadLibrary/1.0 (+https://library.nomadovernormal.com)";
const OUT = "probe-out";
const LOG = path.join(OUT, "log.txt");
fs.mkdirSync(OUT, { recursive: true });

// every line printed also lands in probe-out/log.txt, so a killed job still leaves its evidence
function log(...a) {
  const line = a.map(x => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  console.log(line);
  fs.appendFileSync(LOG, line + "\n");
}
function logBlock(label, text) {
  for (const line of String(text || "").replace(/\s+$/, "").split("\n")) if (line) log(label, line);
}

let lastStart = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, accept = "text/html") {
  const wait = lastStart + 1000 - Date.now();
  if (wait > 0) await sleep(wait);
  lastStart = Date.now();
  const r = await fetch(url, {
    headers: { "User-Agent": UA, accept },
    signal: AbortSignal.timeout(60000),
    redirect: "follow",
  });
  const text = await r.text();
  return { status: r.status, text, headers: Object.fromEntries(r.headers) };
}

function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let out = "", err = "";
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { err += d; });
    p.on("error", e => resolve({ code: -1, out, err: err + String(e) }));
    p.on("close", code => resolve({ code, out, err }));
  });
}

const xmlTag = (body, name) => (String(body).match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i")) || [])[1] || "";
const unxml = s => String(s || "").trim().replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .trim();
const rssItems = xml => [...String(xml || "").matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map(m => m[1]);
function workId(item) {
  const link = unxml(xmlTag(item, "link")) || unxml(xmlTag(item, "guid"));
  let u;
  try { u = new URL(link); } catch { return ""; }
  const m = u.pathname.match(/\/GroupedWork\/([^/?#]+)/i);
  return m ? m[1] : (u.searchParams.get("id") || "");
}
// Same shape the reader builds: lookfor, index, source, sort, page, view, then filter[] appended as its own parameter.
function rssUrl(page, pageSize) {
  const q = new URLSearchParams({ lookfor: "*:*", searchIndex: "Keyword", searchSource: "local", sort: "title", page: String(page) });
  if (pageSize) q.set("pageSize", String(pageSize));
  q.set("view", "rss");
  q.append("filter[]", 'format:"DVD"');
  return `${BASE}/Search/Results?${q}`;
}

async function blocked(stage, r) {
  log(`${stage}: status ${r.status}`);
  log(`${stage}: body: ${JSON.stringify(r.text.slice(0, 300))}`);
  log("RESULT: blocked");
  process.exit(3);
}

try {
  // ---- STAGE A: the reader's own quick test ---------------------------------------------------
  log(`STAGE A: node readers/try-aspen.mjs ${BASE}/`);
  const a = await run(process.execPath, ["readers/try-aspen.mjs", BASE + "/"]);
  logBlock("STAGE A out:", a.out);
  logBlock("STAGE A err:", a.err);
  lastStart = Date.now();   // keep the one second gap before this script's own first request
  if (a.code !== 0) {
    const permanent = /permanent:/.test(a.out + a.err);
    log(`STAGE A: exit ${a.code}; output says permanent: ${permanent}`);
    log(`RESULT: ${permanent ? "blocked" : "done-without-copy"}`);
    process.exit(permanent ? 3 : 1);
  }
  log("STAGE A: exit 0");

  // ---- STAGE B: page 1 and page 2 of the DVD RSS view ----------------------------------------
  const pages = [];
  for (const n of [1, 2]) {
    const url = rssUrl(n);
    log(`STAGE B: GET ${url}`);
    const r = await get(url, "application/rss+xml");
    if (r.status === 403 || r.status === 429) await blocked(`STAGE B page ${n}`, r);
    const its = rssItems(r.text);
    const ids = [...new Set(its.map(workId).filter(Boolean))];
    log(`STAGE B page ${n}: status ${r.status}, content-type ${JSON.stringify(r.headers["content-type"] || "")}`);
    log(`STAGE B page ${n}: ${its.length} <item> elements`);
    log(`STAGE B page ${n}: ${ids.length} grouped-work ids: ${ids.join(", ")}`);
    log(`STAGE B page ${n}: first item title: ${JSON.stringify(unxml(xmlTag(its[0] || "", "title")))}`);
    pages.push({ n, ids, its });
  }
  const [p1, p2] = pages;
  const same = p1.ids.length === p2.ids.length && p1.ids.every((id, i) => id === p2.ids[i]);
  log(`STAGE B: page 2 ${same ? "is identical to" : "differs from"} page 1`);
  log(`STAGE B: first item title on page 1: ${JSON.stringify(unxml(xmlTag(p1.its[0] || "", "title")))}`);

  // ---- STAGE C: pageSize=100 on page 1 -------------------------------------------------------
  const cu = rssUrl(1, 100);
  log(`STAGE C: GET ${cu}`);
  const c = await get(cu, "application/rss+xml");
  if (c.status === 403 || c.status === 429) await blocked("STAGE C", c);
  const cits = rssItems(c.text);
  log(`STAGE C: status ${c.status}, ${cits.length} <item> elements for pageSize=100 on page 1`);
  log(`STAGE C: pageSize 100 ${cits.length >= 100 ? "honoured" : "not honoured"}; ${cits.length > 20 ? `${cits.length} items is more than 20` : `${cits.length} items is 20 or fewer`}`);

  // ---- STAGE D: gated copier dry run, only once the page cap has been measured ---------------
  const aspen = fs.readFileSync("readers/aspen.mjs", "utf8");
  const cap = +((aspen.match(/RSS_MAX_PAGES\s*=\s*(\d+)/) || [])[1] || 0);
  let copied = false;
  if (!(cap > 400)) {
    log(`STAGE D: skipped, readers/aspen.mjs still has RSS_MAX_PAGES = ${cap}; the cap has not been measured yet`);
  } else {
    const OUTDIR = "/tmp/oslri-out", STATE = "/tmp/oslri-state";
    log(`STAGE D: RSS_MAX_PAGES = ${cap}, running the copier dry into ${OUTDIR}`);
    const d = await run(process.execPath,
      ["crawl.mjs", "--out", OUTDIR, "--state", STATE, "--only", "aspen.catalog.oslri.net", "--budget-min", "300", "--dry"],
      { env: { ...process.env, ONLY_URLS: "aspen.catalog.oslri.net|https://wwpl.oslri.net/" } });
    logBlock("STAGE D out:", d.out);
    logBlock("STAGE D err:", d.err);
    log(`STAGE D: exit code ${d.code}`);
    // --dry writes under dry/, a normal run under snap/; read whichever the copier produced
    for (const sub of ["snap", "dry"]) {
      const dir = path.join(OUTDIR, sub);
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir).filter(x => x.endsWith(".json.gz"))) {
        const src = path.join(dir, f);
        const dst = path.join(OUT, f);
        fs.copyFileSync(src, dst);
        copied = true;
        log(`STAGE D: copied ${src} to ${dst}`);
        try {
          const raw = zlib.gunzipSync(fs.readFileSync(dst)).toString("utf8");
          fs.writeFileSync(path.join(OUT, f.replace(/\.gz$/, "")), raw);
          const data = JSON.parse(raw);
          const rows = data.rows || [];
          const per = {};
          for (const r of rows) per[r[3]] = (per[r[3]] || 0) + 1;
          log(`STAGE D: ${f}: ${rows.length} total rows`);
          log(`STAGE D: ${f}: rows per f: ${JSON.stringify(per)}`);
          log(`STAGE D: ${f}: na set: ${data.na ? "yes" : "no"}`);
          for (const r of rows.filter(x => x[3] === "d").slice(0, 10)) log(`STAGE D: ${f}: DVD row ${JSON.stringify(r[1])} (${r[4] || "no year"})`);
        } catch (e) {
          log(`STAGE D: could not read ${f}: ${e.message}`);
        }
      }
    }
    if (!copied) log("STAGE D: no snap/*.json.gz and no dry/*.json.gz was written");
  }

  log(`RESULT: ${copied ? "copied" : "done-without-copy"}`);
  process.exit(0);
} catch (e) {
  log(`unexpected error: ${e && e.stack ? e.stack : String(e)}`);
  log("RESULT: done-without-copy");
  process.exit(1);
}
