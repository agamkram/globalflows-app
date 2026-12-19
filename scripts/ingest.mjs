#!/usr/bin/env node
/**
 * GlobalFlows ingest — public pipes only.
 * FRED CSV graph (no key required), NY Fed Markets API, Yahoo chart API,
 * Bundesbank SDMX, Bank of England IADB, Japan MOF JGB CSV.
 * Empty cell > fake. Writes data/snapshot.json + data/history/*.json
 *
 * History files are append-only. FRED's ICE BofA series are a rolling 3-year
 * license and Yahoo's chart API is a rolling 10 years — a naive overwrite
 * drops a day off the back every day. Merge new prints into the stored file;
 * never truncate. data/history-lengths.json holds the high-water mark so
 * sanity can fail if length ever shrinks.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  seriesFacts,
  applyRealRateAnchors,
  buildLights,
  attachImpulse,
  DEFAULT_IMPULSE,
} from "../score.js";
import { loadLightDist } from "./load-light-dist.mjs";
import { readXlsSheet } from "./read-xls.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CATALOG = path.join(ROOT, "data", "catalog.json");
const OUT = path.join(ROOT, "data", "snapshot.json");
const HIST = path.join(ROOT, "data", "history");
const LENGTHS = path.join(ROOT, "data", "history-lengths.json");
// Which history files were already on this disk when ingest started.
// Sanity uses it so a bare checkout (GitHub, or a hidden data/history)
// is not treated as 175 lost series.
const PRESENT = path.join(ROOT, "data", "history-present.json");

const UA =
  "GlobalFlows/0.1 (+https://markmaga.com; public macro instrument; educational)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function daysSince(isoDate) {
  if (!isoDate) return null;
  const t = Date.parse(isoDate + "T00:00:00Z");
  if (!Number.isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 86400000);
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { "User-Agent": UA, Accept: "*/*", ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${redactUrl(url)}`);
  return res.text();
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${redactUrl(url)}`);
  return res.json();
}

function redactUrl(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.has("api_key")) u.searchParams.set("api_key", "REDACTED");
    return u.toString();
  } catch {
    return String(url).replace(/api_key=[^&]+/gi, "api_key=REDACTED");
  }
}

function parseFredCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    if (comma < 0) continue;
    const date = line.slice(0, comma).trim();
    const raw = line.slice(comma + 1).trim();
    if (!date || raw === "." || raw === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    out.push({ date, value });
  }
  return out;
}

function medianGapDays(points, n = 6) {
  if (!points || points.length < n + 1) return null;
  const gaps = [];
  for (let i = points.length - n; i < points.length; i++) {
    const a = Date.parse(points[i - 1].date + "T00:00:00Z");
    const b = Date.parse(points[i].date + "T00:00:00Z");
    if (Number.isFinite(a) && Number.isFinite(b)) gaps.push((b - a) / 86400000);
  }
  return gaps.length ? median(gaps) : null;
}

async function fetchFred(seriesId, spec) {
  // Unauthenticated CSV graph endpoint — full history for public series.
  // A long weekly series (BUSLOANS from 1947) gets downsampled to monthly
  // unless we ask for weekly explicitly.
  const base = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(seriesId)}`;
  const pull = async (url) => parseFredCsv(await fetchText(url));
  let points = await pull(base);
  if (!points.length) throw new Error(`FRED empty: ${seriesId}`);
  if (spec?.freq === "weekly" && (medianGapDays(points) ?? 0) >= 24) {
    const weekly = await pull(`${base}&fq=${encodeURIComponent("Weekly")}`);
    if (weekly.length && (medianGapDays(weekly) ?? 99) < 24) points = weekly;
  }
  return {
    points,
    source: "FRED",
    sourceUrl: `https://fred.stlouisfed.org/series/${seriesId}`,
  };
}

function parseSdmxCsv(text, dateCol = "TIME_PERIOD", valueCol = "OBS_VALUE") {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].replace(/^\uFEFF/, "").split(";");
  const di = header.indexOf(dateCol);
  const vi = header.indexOf(valueCol);
  if (di < 0 || vi < 0) return [];
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(";");
    const date = (cols[di] || "").trim();
    const raw = (cols[vi] || "").trim();
    if (!date || raw === "" || raw === ".") continue;
    const value = Number(raw.replace(",", "."));
    if (!Number.isFinite(value)) continue;
    out.push({ date, value });
  }
  return out;
}

async function fetchBundesbank(key) {
  // key is FLOW/SERIES.KEY e.g. BBSIS/D.I.ZAR.…
  const slash = key.indexOf("/");
  if (slash < 0) throw new Error("bundesbank key must be FLOW/SERIES");
  const flow = key.slice(0, slash);
  const series = key.slice(slash + 1);
  const url =
    `https://api.statistiken.bundesbank.de/rest/data/${encodeURIComponent(flow)}/${series}` +
    `?detail=dataonly&startPeriod=1997-01-01`;
  const text = await fetchText(url, {
    headers: { Accept: "application/vnd.sdmx.data+csv;version=1.0.0" },
  });
  const points = parseSdmxCsv(text);
  if (!points.length) throw new Error(`Bundesbank empty: ${key}`);
  return {
    points,
    source: "Deutsche Bundesbank",
    sourceUrl: `https://api.statistiken.bundesbank.de/rest/data/${flow}/${series}`,
  };
}

const BOE_MONTHS = {
  Jan: "01",
  Feb: "02",
  Mar: "03",
  Apr: "04",
  May: "05",
  Jun: "06",
  Jul: "07",
  Aug: "08",
  Sep: "09",
  Oct: "10",
  Nov: "11",
  Dec: "12",
};

function parseBoeDate(s) {
  const m = String(s).trim().match(/^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/);
  if (!m) return null;
  const mon = BOE_MONTHS[m[2]];
  if (!mon) return null;
  return `${m[3]}-${mon}-${m[1].padStart(2, "0")}`;
}

async function fetchBoe(code) {
  const url =
    "https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes" +
    `&Datefrom=01/Jan/1998&Dateto=now&SeriesCodes=${encodeURIComponent(code)}` +
    "&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N";
  const text = await fetchText(url);
  const lines = text.trim().split(/\r?\n/);
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const comma = line.indexOf(",");
    if (comma < 0) continue;
    const date = parseBoeDate(line.slice(0, comma));
    const raw = line.slice(comma + 1).trim();
    if (!date || raw === "" || raw === ".") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    out.push({ date, value });
  }
  if (!out.length) throw new Error(`BoE empty: ${code}`);
  return {
    points: out,
    source: "Bank of England",
    sourceUrl: `https://www.bankofengland.co.uk/boeapps/database/fromshowcolumns.asp?SeriesCodes=${encodeURIComponent(code)}&UsingCodes=Y`,
  };
}

function parseMofDate(s) {
  const m = String(s).trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

function parseMofJgbCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let header = null;
  let tenorIdx = -1;
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(",");
    if (!header) {
      if (cols[0] && cols[0].trim() === "Date") {
        header = cols.map((c) => c.trim());
        tenorIdx = header.indexOf("10Y");
      }
      continue;
    }
    if (tenorIdx < 0) break;
    const date = parseMofDate(cols[0]);
    const raw = (cols[tenorIdx] || "").trim();
    if (!date || raw === "" || raw === "-") continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    out.push({ date, value });
  }
  return out;
}

async function fetchMofJgb() {
  const histUrl =
    "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv";
  const liveUrl =
    "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv";
  const hist = parseMofJgbCsv(await fetchText(histUrl));
  let live = [];
  try {
    live = parseMofJgbCsv(await fetchText(liveUrl));
  } catch {
    live = [];
  }
  const byDate = new Map();
  for (const p of hist) byDate.set(p.date, p.value);
  for (const p of live) byDate.set(p.date, p.value);
  const points = [...byDate.entries()]
    .map(([date, value]) => ({ date, value }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (points.length < 200) throw new Error("MOF JGB thin");
  return {
    points,
    source: "Japan Ministry of Finance",
    sourceUrl: histUrl,
  };
}

async function fetchFredApi(seriesId, apiKey) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(seriesId)}&api_key=${apiKey}&file_type=json&observation_start=1990-01-01`;
  const json = await fetchJson(url);
  const points = (json.observations || [])
    .filter((o) => o.value !== ".")
    .map((o) => ({ date: o.date, value: Number(o.value) }))
    .filter((p) => Number.isFinite(p.value));
  if (!points.length) throw new Error(`FRED API empty: ${seriesId}`);
  return {
    points,
    source: "FRED API",
    sourceUrl: `https://fred.stlouisfed.org/series/${seriesId}`,
  };
}

// The observations API 500s under a full morning pull, and the public CSV now
// answers 403 to cloud runners. Try the API first; the CSV is the last resort.
async function fetchFredAny(seriesId, apiKey, spec) {
  if (!apiKey) return fetchFred(seriesId, spec);
  try {
    return await fetchFredApi(seriesId, apiKey);
  } catch (err) {
    process.stdout.write(`API fail (${err.message}); CSV… `);
    return fetchFred(seriesId, spec);
  }
}

async function fetchNyfedSofr() {
  // Last ~years via search; fall back to last 1000
  const url =
    "https://markets.newyorkfed.org/api/rates/secured/sofr/search.json?startDate=2018-01-01&endDate=2099-12-31";
  try {
    const json = await fetchJson(url);
    const rows = json.refRates || json.rates || [];
    const points = rows
      .map((r) => ({
        date: r.effectiveDate || r.date,
        value: Number(r.percentRate ?? r.rate),
      }))
      .filter((p) => p.date && Number.isFinite(p.value))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!points.length) throw new Error("empty");
    return {
      points,
      source: "NY Fed Markets",
      sourceUrl: "https://www.newyorkfed.org/markets/reference-rates/sofr",
    };
  } catch {
    const last = await fetchJson(
      "https://markets.newyorkfed.org/api/rates/secured/sofr/last/1000.json"
    );
    const rows = last.refRates || last.rates || [];
    const points = rows
      .map((r) => ({
        date: r.effectiveDate || r.date,
        value: Number(r.percentRate ?? r.rate),
      }))
      .filter((p) => p.date && Number.isFinite(p.value))
      .sort((a, b) => a.date.localeCompare(b.date));
    return {
      points,
      source: "NY Fed Markets",
      sourceUrl: "https://www.newyorkfed.org/markets/reference-rates/sofr",
    };
  }
}

async function fetchYahoo(symbol) {
  // Explicit period1/period2 — range=max downsamples long history to quarterly
  // and silently truncates the archive the bake needs back to 2003.
  const period1 = Math.floor(Date.parse("1980-01-01T00:00:00Z") / 1000);
  const period2 = Math.floor(Date.now() / 1000);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?period1=${period1}&period2=${period2}&interval=1d&includePrePost=false`;
  let json;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      json = await fetchJson(url, {
        headers: { Accept: "application/json" },
      });
      break;
    } catch (e) {
      const msg = String(e.message || e);
      if (msg.includes("429") && attempt < 3) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo empty: ${symbol}`);
  const ts = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  // Adjusted close, where Yahoo has it. For a bond fund the coupon *is* the
  // return — high yield rose 53% of six-month windows on price and 80% on total
  // return over the last decade — so measuring TLT or HYG on price alone
  // understates every one of them and quietly flatters any call against duration
  // or credit. Yahoo back-adjusts, so the latest point still equals the real
  // close and the tape shows a genuine price; only the history is put on a
  // like-for-like footing. Futures and cash indices have no distribution to
  // adjust for and come back unchanged.
  const adj = result.indicators?.adjclose?.[0]?.adjclose || [];
  const points = [];
  for (let i = 0; i < ts.length; i++) {
    const v = Number.isFinite(adj[i]) ? adj[i] : closes[i];
    if (v == null || !Number.isFinite(v)) continue;
    const d = new Date(ts[i] * 1000);
    const date = d.toISOString().slice(0, 10);
    points.push({ date, value: v });
  }
  if (!points.length) throw new Error(`Yahoo no closes: ${symbol}`);
  return {
    points,
    source: "Yahoo Finance",
    sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
  };
}

/**
 * S&P 500 trailing earnings yield from Robert Shiller's monthly data, the same
 * numbers multpl.com republished until it went offline in November 2026.
 * Reported 12-month earnings lag the price by a few months; months after the
 * last report carry that earnings figure forward, and the newest point divides
 * it by the latest S&P close, as multpl did.
 */
async function fetchShillerEarningsYield() {
  const page = "https://shillerdata.com/";
  const link = (await fetchText(page)).match(/href="([^"]*ie_data\.xls[^"]*)"/i);
  if (!link) throw new Error("Shiller: no ie_data.xls link on shillerdata.com");
  const url = link[1].startsWith("//") ? `https:${link[1]}` : link[1];
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Shiller ie_data.xls ${res.status}`);
  const rows = readXlsSheet(Buffer.from(await res.arrayBuffer()), "Data");

  // Column A is year.month (2026.1 is October), B the S&P price, D 12-month earnings.
  const points = [];
  let lastE = null;
  let lastEDate = null;
  for (const row of rows) {
    const [ym, price, , earnings] = row || [];
    if (!(ym >= 1871) || !(price > 0)) continue;
    const year = Math.floor(ym);
    const month = Math.round((ym - year) * 100);
    if (month < 1 || month > 12) continue;
    const date = `${year}-${String(month).padStart(2, "0")}-01`;
    if (Number.isFinite(earnings)) {
      lastE = earnings;
      lastEDate = date;
    }
    if (lastE != null) points.push({ date, value: (lastE / price) * 100 });
  }
  if (points.length < 1000) throw new Error(`Shiller thin (${points.length})`);
  // Earnings normally trail by about a quarter. Far older means the file stopped
  // updating, and a fresh price must not hide frozen earnings.
  if (daysSince(lastEDate) > 240) throw new Error(`Shiller earnings stop at ${lastEDate}`);

  try {
    const spx = (await fetchYahoo("^GSPC")).points.at(-1);
    if (spx && spx.date > points.at(-1).date)
      points.push({ date: spx.date, value: (lastE / spx.value) * 100 });
  } catch (e) {
    process.stdout.write(`(no S&P close: ${e.message}) `);
  }
  return { points, source: `Shiller (earnings to ${lastEDate.slice(0, 7)})`, sourceUrl: page };
}

function mean(arr) {
  if (!arr.length) return NaN;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function median(arr) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function stdev(arr) {
  if (arr.length < 2) return NaN;
  const m = mean(arr);
  const v = mean(arr.map((x) => (x - m) ** 2));
  return Math.sqrt(v);
}

function percentileRank(arr, value) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  let below = 0;
  for (const x of sorted) {
    if (x < value) below++;
    else break;
  }
  return below / sorted.length;
}

function windowPoints(points, years) {
  if (!points.length) return [];
  const last = points[points.length - 1].date;
  const end = new Date(last + "T00:00:00Z");
  const start = new Date(end);
  start.setUTCFullYear(start.getUTCFullYear() - years);
  const s = start.toISOString().slice(0, 10);
  return points.filter((p) => p.date >= s);
}

function yoyTransform(points) {
  const byDate = new Map(points.map((p) => [p.date, p.value]));
  const out = [];
  for (const p of points) {
    const d = new Date(p.date + "T00:00:00Z");
    d.setUTCFullYear(d.getUTCFullYear() - 1);
    // find nearest prior within 20 days
    let found = null;
    for (let k = 0; k < 25; k++) {
      const tryD = new Date(d);
      tryD.setUTCDate(tryD.getUTCDate() - k);
      const key = tryD.toISOString().slice(0, 10);
      if (byDate.has(key)) {
        found = byDate.get(key);
        break;
      }
    }
    if (found != null && found !== 0) {
      out.push({ date: p.date, value: (p.value / found - 1) * 100 });
    }
  }
  return out;
}

function diffTransform(points) {
  const out = [];
  for (let i = 1; i < points.length; i++) {
    out.push({
      date: points[i].date,
      value: points[i].value - points[i - 1].value,
    });
  }
  return out;
}

function alignWeeklyApprox(aPts, bPts) {
  // map B onto A's dates via last-known
  const b = [...bPts].sort((x, y) => x.date.localeCompare(y.date));
  let j = 0;
  const out = [];
  for (const a of aPts) {
    while (j + 1 < b.length && b[j + 1].date <= a.date) j++;
    if (b[j] && b[j].date <= a.date) {
      out.push({ date: a.date, a: a.value, b: b[j].value });
    }
  }
  return out;
}

function computeStats(points, spec = {}) {
  return seriesFacts(points, spec);
}

/** Union by date. Incoming wins on overlap (revisions); prior-only dates stay. */
function mergePoints(priorPoints, incomingPoints) {
  const byDate = new Map();
  for (const p of priorPoints || []) {
    if (p?.date && Number.isFinite(p.value)) byDate.set(p.date, p.value);
  }
  const incomingDates = new Set();
  for (const p of incomingPoints || []) {
    if (!p?.date || !Number.isFinite(p.value)) continue;
    byDate.set(p.date, p.value);
    incomingDates.add(p.date);
  }
  const points = [...byDate.entries()]
    .map(([date, value]) => ({ date, value }))
    .sort((a, b) => a.date.localeCompare(b.date));
  let preserved = 0;
  for (const p of priorPoints || []) {
    if (p?.date && Number.isFinite(p.value) && !incomingDates.has(p.date)) preserved++;
  }
  return { points, preserved };
}

async function loadLengthLedger() {
  try {
    return JSON.parse(await fs.readFile(LENGTHS, "utf8"));
  } catch {
    return { updatedAt: null, series: {} };
  }
}

/**
 * Write a history file after merging with whatever is already on disk.
 * Updates the high-water length ledger. Throws if the merge somehow shortens.
 * When `raw` is provided (transformed series), it is merged and stored alongside
 * so derived ratios can still see dollar levels after a rolling window truncates.
 */
async function writeHistory(id, payload, lengthLedger) {
  let priorFile = null;
  try {
    priorFile = JSON.parse(await fs.readFile(path.join(HIST, `${id}.json`), "utf8"));
  } catch {
    priorFile = null;
  }
  const prior = Array.isArray(priorFile?.points) ? priorFile.points : [];
  const priorN = prior.length;
  const { points, preserved } = mergePoints(prior, payload.points || []);
  if (priorN && points.length < priorN) {
    throw new Error(
      `${id}: append-only merge shrank history ${priorN} → ${points.length}`
    );
  }

  let raw = null;
  let rawPreserved = 0;
  if (payload.raw) {
    const priorRaw = Array.isArray(priorFile?.raw) ? priorFile.raw : [];
    const mergedRaw = mergePoints(priorRaw, payload.raw);
    raw = mergedRaw.points;
    rawPreserved = mergedRaw.preserved;
    if (priorRaw.length && raw.length < priorRaw.length) {
      throw new Error(
        `${id}: append-only raw merge shrank ${priorRaw.length} → ${raw.length}`
      );
    }
  }

  const { raw: _incomingRaw, ...rest } = payload;
  const out = { ...rest, id, points };
  if (raw) out.raw = raw;
  await fs.writeFile(path.join(HIST, `${id}.json`), JSON.stringify(out, null, 0));

  const first = (raw || points)[0]?.date || null;
  const last = (raw || points)[(raw || points).length - 1]?.date || null;
  const prev = lengthLedger.series[id];
  // Prefer raw length for transformed series — YoY/diff drop ~a year of scored points
  // without losing observations.
  const countForLedger = raw ? raw.length : points.length;
  // Floor is this disk's file, not the committed ledger. A GitHub runner has
  // no data/history; max(laptop high-water, fresh pull) makes sanity fail
  // every morning even when the feed is complete.
  const high = priorFile ? Math.max(priorN, countForLedger) : countForLedger;
  lengthLedger.series[id] = {
    n: high,
    first:
      priorFile && prev?.first && first
        ? prev.first < first
          ? prev.first
          : first
        : first,
    last,
  };
  return {
    n: points.length,
    preserved: preserved + rawPreserved,
    first,
    last,
    points,
    raw,
  };
}

async function loadDotEnv(dir) {
  try {
    const text = await fs.readFile(path.join(dir, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq < 1) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
        v = v.slice(1, -1);
      if (k && process.env[k] == null) process.env[k] = v;
    }
  } catch {
    /* no .env */
  }
}

function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 10) return null;
  const a = xs.slice(-n);
  const b = ys.slice(-n);
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  if (!da || !db) return null;
  return num / Math.sqrt(da * db);
}

async function main() {
  await loadDotEnv(ROOT);
  const catalog = JSON.parse(await fs.readFile(CATALOG, "utf8"));
  await fs.mkdir(HIST, { recursive: true });
  const lengthLedger = await loadLengthLedger();
  const presentIds = [];
  try {
    for (const name of await fs.readdir(HIST)) {
      if (name.endsWith(".json")) presentIds.push(name.slice(0, -5));
    }
  } catch {
    /* empty folder */
  }
  await fs.writeFile(
    PRESENT,
    JSON.stringify({ recordedAt: new Date().toISOString(), ids: presentIds }, null, 2) +
      "\n"
  );

  const apiKey = process.env.FRED_API_KEY || "";
  const marketsOnly = process.env.GF_MARKETS_ONLY === "1";
  const results = {};
  const errors = [];
  const rawPoints = {};
  let preservedTotal = 0;

  const only = (process.env.INGEST_ONLY || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let priorSeries = {};
  if (marketsOnly || only.length) {
    try {
      const prev = JSON.parse(await fs.readFile(path.join(ROOT, "snapshot.json"), "utf8"));
      priorSeries = prev.series || {};
      console.log(
        `${marketsOnly ? "Markets-only" : "Partial"} refresh — keeping ${Object.keys(priorSeries).length} prior series…`
      );
    } catch {
      console.log("Partial refresh — no prior snapshot, full pull for selected…");
    }
  }

  const isMarketSeries = (s) =>
    s.street === "markets" ||
    s.layer === "markets" ||
    !!s.marketBucket;

  console.log(
    marketsOnly
      ? `Ingesting market tape (${catalog.series.filter(isMarketSeries).length} series)…`
      : `Ingesting ${catalog.series.length} series…`
  );

  for (const s of catalog.series) {
    if (s.pipe === "derived") continue;
    if (marketsOnly && !isMarketSeries(s)) {
      if (priorSeries[s.id]) results[s.id] = priorSeries[s.id];
      continue;
    }
    if (only.length && !only.includes(s.id)) {
      if (priorSeries[s.id]) results[s.id] = priorSeries[s.id];
      continue;
    }
    process.stdout.write(`  ${s.id} (${s.pipe})… `);
    try {
      let got;
      if (s.pipe === "fred") {
        if (!s.fred) throw new Error("missing fred id");
        got = await fetchFredAny(s.fred, apiKey, s);
      } else if (s.pipe === "nyfed") {
        got = await fetchNyfedSofr();
      } else if (s.pipe === "yahoo") {
        got = await fetchYahoo(s.yahoo);
      } else if (s.pipe === "shiller") {
        got = await fetchShillerEarningsYield();
      } else if (s.pipe === "bundesbank") {
        if (!s.bundesbank) throw new Error("missing bundesbank key");
        got = await fetchBundesbank(s.bundesbank);
      } else if (s.pipe === "boe") {
        if (!s.boe) throw new Error("missing boe code");
        got = await fetchBoe(s.boe);
      } else if (s.pipe === "mof_jgb") {
        got = await fetchMofJgb();
      } else {
        throw new Error(`unknown pipe ${s.pipe}`);
      }

      let points = got.points;
      // Keep the untransformed print: ratios like reserves/GDP need the dollar
      // level of a series the catalog publishes as YoY.
      const incomingRaw = got.points;
      if (s.transform === "yoy") points = yoyTransform(points);
      if (s.transform === "diff") points = diffTransform(points);

      const wrote = await writeHistory(
        s.id,
        {
          id: s.id,
          source: got.source,
          sourceUrl: got.sourceUrl,
          points,
          transform: s.transform || null,
          ...(s.transform ? { raw: incomingRaw } : {}),
        },
        lengthLedger
      );
      points = wrote.points;
      // Derived blocks need levels: merged points when untransformed, else merged raw.
      rawPoints[s.id] = s.transform ? wrote.raw || incomingRaw : points;
      if (wrote.preserved) {
        preservedTotal += wrote.preserved;
        process.stdout.write(`kept ${wrote.preserved} older · `);
      }

      const stats = computeStats(points, s);
      const staleDays = daysSince(stats.asOf);
      // Discontinued mirrors (e.g. old leading index) must not drive lights
      const stale = staleDays != null && staleDays > 400;
      results[s.id] = {
        id: s.id,
        name: s.name,
        layer: s.street || s.layer,
        street: s.street || s.layer,
        causal: s.causal || null,
        units: s.transform === "yoy" ? "% YoY" : s.transform === "diff" ? "change" : s.units,
        freq: s.freq,
        sign: s.sign ?? 0,
        light: stale ? null : s.light || null,
        impulseLight: stale ? null : s.impulseLight || null,
        weight: s.weight || 1,
        voteMaxAgeDays: s.voteMaxAgeDays || undefined,
        marketBucket: s.marketBucket || null,
        order: s.order ?? null,
        note: s.note || null,
        sub: s.sub || s.fred || s.yahoo || s.id,
        search: s.search || s.sub || s.fred || s.yahoo || s.id,
        freshness: stale ? "stale" : s.freshness || "live",
        source: got.source,
        sourceUrl: s.sourceUrl || got.sourceUrl,
        ...stats,
        status: stale ? "stale" : "ok",
        staleDays,
      };
      console.log(
        `${stale ? "STALE" : "ok"}  asOf=${stats.asOf}  n=${stats.n}${stale ? ` (${staleDays}d)` : ""}`
      );
    } catch (e) {
      console.log(`FAIL  ${e.message}`);
      errors.push({ id: s.id, error: String(e.message || e) });
      results[s.id] = {
        id: s.id,
        name: s.name,
        layer: s.layer,
        units: s.units,
        freq: s.freq,
        sign: s.sign ?? 0,
        light: s.light || null,
        impulseLight: s.impulseLight || null,
        weight: s.weight || 1,
        note: s.note || null,
        freshness: s.freshness || "live",
        source: s.pipe,
        sourceUrl: s.sourceUrl || null,
        latest: null,
        asOf: null,
        n: 0,
        anchor: { kind: "none", score: null, why: "empty", votes: false },
        impulse: null,
        status: "empty",
        error: String(e.message || e),
      };
    }
    await sleep(s.pipe === "yahoo" ? 350 : 100);
  }

  // Derived: net liquidity ≈ WALCL − TGA − ON RRP (scale WALCL millions → billions)
  try {
    const walcl = JSON.parse(await fs.readFile(path.join(HIST, "WALCL.json"), "utf8"));
    const tga = JSON.parse(await fs.readFile(path.join(HIST, "WTREGEN.json"), "utf8"));
    const rrp = JSON.parse(await fs.readFile(path.join(HIST, "RRPONTSYD.json"), "utf8"));
    const aligned = alignWeeklyApprox(walcl.points, tga.points);
    const rrpSorted = [...rrp.points].sort((a, b) => a.date.localeCompare(b.date));
    let rj = 0;
    const points = [];
    for (const row of aligned) {
      while (rj + 1 < rrpSorted.length && rrpSorted[rj + 1].date <= row.date) rj++;
      const rrpV = rrpSorted[rj] && rrpSorted[rj].date <= row.date ? rrpSorted[rj].value : null;
      if (rrpV == null) continue;
      // WALCL & TGA (WTREGEN) are millions on FRED; ON RRP is billions
      const walclBn = row.a / 1000;
      const tgaBn = row.b / 1000;
      points.push({ date: row.date, value: walclBn - tgaBn - rrpV });
    }
    await writeHistory(
      "NET_LIQ",
      { id: "NET_LIQ", source: "derived", points },
      lengthLedger
    );
    const meta = catalog.series.find((x) => x.id === "NET_LIQ");
    const netMerged = JSON.parse(await fs.readFile(path.join(HIST, "NET_LIQ.json"), "utf8"));
    const stats = computeStats(netMerged.points, meta);
    results.NET_LIQ = {
      id: "NET_LIQ",
      name: meta.name,
      layer: meta.street || "liquidity",
      street: meta.street || "liquidity",
      causal: meta.causal || "liquidity",
      units: meta.units,
      freq: "weekly",
      sign: 1,
      light: meta.light || null,
      impulseLight: meta.impulseLight || "liquidity",
      weight: meta.weight || 1,
      note: meta.note,
      sub: meta.sub || "WALCL−TGA−RRP",
      search: meta.search || meta.sub || "WALCL−TGA−RRP",
      freshness: "live",
      source: "derived (WALCL − TGA − ON RRP)",
      sourceUrl: meta.sourceUrl,
      ...stats,
      status: "ok",
    };
    console.log(`  NET_LIQ (derived)… ok  asOf=${stats.asOf}`);
  } catch (e) {
    console.log(`  NET_LIQ FAIL  ${e.message}`);
    errors.push({ id: "NET_LIQ", error: String(e.message || e) });
  }

  async function emitDerived(id, points, sourceLabel) {
    const meta = catalog.series.find((x) => x.id === id);
    if (!meta) throw new Error(`no catalog entry for ${id}`);
    await writeHistory(id, { id, source: "derived", points }, lengthLedger);
    const merged = JSON.parse(await fs.readFile(path.join(HIST, `${id}.json`), "utf8"));
    const stats = computeStats(merged.points, meta);
    results[id] = {
      id,
      name: meta.name,
      layer: meta.street || meta.layer,
      street: meta.street || meta.layer,
      causal: meta.causal || null,
      units: meta.units,
      freq: meta.freq,
      sign: meta.sign ?? 0,
      light: meta.light || null,
      impulseLight: meta.impulseLight || null,
      weight: meta.weight || 1,
      marketBucket: meta.marketBucket || null,
      order: meta.order ?? null,
      note: meta.note || null,
      sub: meta.sub || id,
      search: meta.search || id,
      freshness: meta.freshness || "live",
      source: sourceLabel,
      sourceUrl: meta.sourceUrl || null,
      ...stats,
      status: "ok",
      staleDays: daysSince(stats.asOf),
    };
    console.log(`  ${id} (derived)… ok  asOf=${stats.asOf}  n=${stats.n}`);
  }

  // Derived: overnight funding minus the policy ceiling, in bp. From 2018-04-02
  // that is SOFR − DFEDTARU. Before SOFR, EFFR − target (DFEDTAR then DFEDTARU)
  // on the same band so Liquidity keeps a funding ballot through the archive —
  // not a 2-ballot light pre-2018 and a 3-ballot light after under one centre.
  try {
    const SOFR_START = "2018-04-02";
    const sofr = JSON.parse(await fs.readFile(path.join(HIST, "SOFR.json"), "utf8"));
    const effrPts =
      rawPoints.EFFR ||
      JSON.parse(await fs.readFile(path.join(HIST, "EFFR.json"), "utf8")).points ||
      [];
    let legacy = [...(rawPoints.DFEDTAR || [])];
    if (!legacy.length) {
      try {
        legacy = JSON.parse(await fs.readFile(path.join(HIST, "DFEDTAR.json"), "utf8")).points || [];
      } catch {
        /* optional — DFEDTARU covers post-2008 */
      }
    }
    const upper = [...(rawPoints.DFEDTARU || [])].sort((a, b) => a.date.localeCompare(b.date));
    legacy = legacy.sort((a, b) => a.date.localeCompare(b.date));
    const effr = [...effrPts].sort((a, b) => a.date.localeCompare(b.date));
    if (!upper.length && !legacy.length) throw new Error("no fed funds target history");
    if (!effr.length) throw new Error("no EFFR history for pre-SOFR funding");

    const targetAt = (date, uiRef, liRef) => {
      while (uiRef.i + 1 < upper.length && upper[uiRef.i + 1].date <= date) uiRef.i++;
      while (liRef.i + 1 < legacy.length && legacy[liRef.i + 1].date <= date) liRef.i++;
      if (upper[uiRef.i] && upper[uiRef.i].date <= date) return upper[uiRef.i].value;
      if (legacy[liRef.i] && legacy[liRef.i].date <= date) return legacy[liRef.i].value;
      return null;
    };

    const ui = { i: 0 };
    const li = { i: 0 };
    const pre = [];
    for (const p of effr) {
      if (p.date >= SOFR_START) break;
      const t = targetAt(p.date, ui, li);
      if (t == null || !Number.isFinite(p.value)) continue;
      pre.push({ date: p.date, value: (p.value - t) * 100 });
    }
    ui.i = 0;
    li.i = 0;
    const post = [];
    for (const p of sofr.points || []) {
      if (p.date < SOFR_START) continue;
      const t = targetAt(p.date, ui, li);
      if (t == null || !Number.isFinite(p.value)) continue;
      post.push({ date: p.date, value: (p.value - t) * 100 });
    }
    const points = [...pre, ...post];
    if (points.length < 100) throw new Error(`thin overlap (${points.length})`);
    await emitDerived(
      "SOFR_SPREAD",
      points,
      `derived (EFFR−target pre-${SOFR_START}; SOFR−target from ${SOFR_START})`
    );
  } catch (e) {
    console.log(`  SOFR_SPREAD FAIL  ${e.message}`);
    errors.push({ id: "SOFR_SPREAD", error: String(e.message || e) });
  }

  // Derived: plumbing as a share of nominal GDP. Dollar reserves grow with the
  // economy, so only the ratio can carry a band that still means the same thing
  // in ten years.
  try {
    const gdp = [...(rawPoints.GDP || [])].sort((a, b) => a.date.localeCompare(b.date));
    if (gdp.length < 8) throw new Error("no nominal GDP level history");
    const shareOfGdp = (points, toBn) => {
      let gi = 0;
      const out = [];
      for (const p of points) {
        while (gi + 1 < gdp.length && gdp[gi + 1].date <= p.date) gi++;
        if (!gdp[gi] || gdp[gi].date > p.date || !gdp[gi].value) continue;
        out.push({ date: p.date, value: ((p.value * toBn) / gdp[gi].value) * 100 });
      }
      return out;
    };
    const reserves = JSON.parse(await fs.readFile(path.join(HIST, "WRESBAL.json"), "utf8"));
    const netliq = JSON.parse(await fs.readFile(path.join(HIST, "NET_LIQ.json"), "utf8"));
    // WRESBAL is USD millions on FRED; NET_LIQ is already billions.
    await emitDerived(
      "RESERVES_GDP",
      shareOfGdp(reserves.points, 1 / 1000),
      "derived (bank reserves ÷ nominal GDP)"
    );
    await emitDerived(
      "NETLIQ_GDP",
      shareOfGdp(netliq.points, 1),
      "derived (net liquidity ÷ nominal GDP)"
    );
  } catch (e) {
    console.log(`  GDP-share plumbing FAIL  ${e.message}`);
    errors.push({ id: "RESERVES_GDP", error: String(e.message || e) });
  }

  // Derived: the global money machine, in dollars.
  //
  // The app is called GlobalFlows but every voter was American, which made the
  // name a promise the model did not keep. These four put the rest of the world
  // in the lights.
  //
  // Adding balance sheets denominated in euro, yen and dollars requires converting
  // them first, and the conversion has to use market rates on the day rather than a
  // single spot rate, or the history becomes a chart of the exchange rate. FRED's
  // daily FX runs back to 1999 (euro) and 1971 (yen), deeper than the Yahoo
  // pairs already on the tape, so it is fetched here instead.
  try {
    const sorted = (a) => [...(a || [])].sort((x, y) => x.date.localeCompare(y.date));
    /** Step a forward-fill cursor to the last print on or before `date`. */
    const fill = (pts, state, date) => {
      while (state.i + 1 < pts.length && pts[state.i + 1].date <= date) state.i++;
      const p = pts[state.i];
      return p && p.date <= date ? p.value : null;
    };
    /** Change versus the print closest to a year earlier, in percent. */
    const yoy = (points, tolDays) => {
      const out = [];
      for (let i = 0; i < points.length; i++) {
        const t = Date.parse(points[i].date) - 365 * 86400000;
        let best = null;
        for (let j = i; j >= 0; j--) {
          const d = Math.abs(Date.parse(points[j].date) - t);
          if (best === null || d < best.d) best = { d, v: points[j].value };
          if (Date.parse(points[j].date) < t - tolDays * 86400000) break;
        }
        if (!best || best.d > tolDays * 86400000 || !best.v) continue;
        out.push({
          date: points[i].date,
          value: ((points[i].value - best.v) / Math.abs(best.v)) * 100,
        });
      }
      return out;
    };

    // Dollar, 12m change needs no FX legs, so it lands before they can fail.
    const dollar = sorted(rawPoints.DTWEXBGS);
    if (dollar.length > 300)
      await emitDerived("DOLLAR_YOY", yoy(dollar, 12), "derived (broad dollar, 12-month change)");

    const [eur, jpy] = await Promise.all([
      fetchFredAny("DEXUSEU", apiKey),
      fetchFredAny("DEXJPUS", apiKey),
    ]);
    const usdPerEur = sorted(eur.points); // dollars per euro
    const jpyPerUsd = sorted(jpy.points); // yen per dollar

    const fed = sorted(rawPoints.WALCL); // USD mn
    const ecb = sorted(rawPoints.ECBASSETS); // EUR mn
    const boj = sorted(rawPoints.JPNASSETS); // hundreds of millions of yen
    const pbc = sorted(rawPoints.TRESEGCNM052N); // USD mn
    if (!fed.length || !ecb.length || !boj.length || !pbc.length)
      throw new Error("missing a central bank leg");

    // The Fed's weekly print is the densest of the four balance sheets, so it sets
    // the grid and the slower legs are carried forward onto it.
    const cur = { ecb: { i: 0 }, boj: { i: 0 }, pbc: { i: 0 }, eur: { i: 0 }, jpy: { i: 0 } };
    const start = [ecb[0].date, boj[0].date, usdPerEur[0].date, jpyPerUsd[0].date].sort().pop();
    const g4 = [];
    for (const p of fed) {
      if (p.date < start) continue;
      const e = fill(ecb, cur.ecb, p.date);
      const b = fill(boj, cur.boj, p.date);
      const c = fill(pbc, cur.pbc, p.date);
      const fx = fill(usdPerEur, cur.eur, p.date);
      const fy = fill(jpyPerUsd, cur.jpy, p.date);
      if ([e, b, c, fx, fy].some((v) => v == null) || !fy) continue;
      // Everything to USD millions, then to trillions.
      const usd = p.value + e * fx + (b * 100) / fy + c;
      g4.push({ date: p.date, value: usd / 1e6 });
    }
    if (g4.length < 200) throw new Error(`thin G4 overlap (${g4.length})`);
    await emitDerived("GLOBAL_CB", g4, "derived (Fed + ECB + BoJ + China FX reserves, in USD)");
    await emitDerived("GLOBAL_CB_YOY", yoy(g4, 20), "derived (G4 assets, 12-month change)");
  } catch (e) {
    console.log(`  GLOBAL_CB FAIL  ${e.message}`);
    errors.push({ id: "GLOBAL_CB", error: String(e.message || e) });
  }

  try {
    const sorted = (a) => [...(a || [])].sort((x, y) => x.date.localeCompare(y.date));
    const fill = (pts, state, date) => {
      while (state.i + 1 < pts.length && pts[state.i + 1].date <= date) state.i++;
      const p = pts[state.i];
      return p && p.date <= date ? p.value : null;
    };
    // Daily Bund (Bundesbank), gilt (BoE) and JGB (MOF). Carry each last print
    // forward onto the union calendar so holidays don't drop a country.
    const de = sorted(rawPoints.DE10Y);
    const gb = sorted(rawPoints.GB10Y);
    const jp = sorted(rawPoints.JP10Y);
    if (de.length && gb.length && jp.length) {
      const dates = [...new Set([...de, ...gb, ...jp].map((p) => p.date))].sort();
      const cur = { de: { i: 0 }, gb: { i: 0 }, jp: { i: 0 } };
      const g3 = [];
      for (const date of dates) {
        const d = fill(de, cur.de, date);
        const g = fill(gb, cur.gb, date);
        const j = fill(jp, cur.jp, date);
        if (d == null || g == null || j == null) continue;
        g3.push({ date, value: (d + g + j) / 3 });
      }
      if (g3.length > 200)
        await emitDerived(
          "G3_10Y",
          g3,
          "derived (mean of daily Bund, gilt and JGB 10-year)"
        );
      else console.log(`  G3_10Y skip  thin overlap (${g3.length})`);
    } else {
      console.log("  G3_10Y skip  missing a daily 10-year leg");
    }
  } catch (e) {
    console.log(`  G3_10Y FAIL  ${e.message}`);
    errors.push({ id: "G3_10Y", error: String(e.message || e) });
  }

  // Derived: stock-bond 60d corr using SPX returns vs -DGS10 changes (approx)
  try {
    const spx = JSON.parse(await fs.readFile(path.join(HIST, "SPX.json"), "utf8"));
    const dgs = JSON.parse(await fs.readFile(path.join(HIST, "DGS10.json"), "utf8"));
    const aligned = alignWeeklyApprox(spx.points, dgs.points);
    const spRet = [];
    const bdRet = [];
    for (let i = 1; i < aligned.length; i++) {
      spRet.push(aligned[i].a / aligned[i - 1].a - 1);
      // bond proxy: negative yield change
      bdRet.push(-(aligned[i].b - aligned[i - 1].b));
    }
    const corrPoints = [];
    const win = 60;
    for (let i = win; i < spRet.length; i++) {
      const c = pearson(spRet.slice(i - win, i), bdRet.slice(i - win, i));
      if (c == null) continue;
      corrPoints.push({ date: aligned[i + 1].date, value: c });
    }
    await writeHistory(
      "STOCK_BOND_CORR",
      { id: "STOCK_BOND_CORR", source: "derived", points: corrPoints },
      lengthLedger
    );
    const meta = catalog.series.find((x) => x.id === "STOCK_BOND_CORR");
    const corrMerged = JSON.parse(
      await fs.readFile(path.join(HIST, "STOCK_BOND_CORR.json"), "utf8")
    );
    const stats = computeStats(corrMerged.points, meta);
    results.STOCK_BOND_CORR = {
      id: "STOCK_BOND_CORR",
      name: meta.name,
      layer: meta.street || "risk",
      street: meta.street || "risk",
      causal: meta.causal || "risk",
      units: meta.units,
      freq: "daily",
      sign: 0,
      light: null,
      weight: 1,
      sub: meta.sub || "SPX vs −ΔDGS10",
      search: meta.search || meta.sub || "SPX vs −ΔDGS10",
      freshness: "live",
      source: "derived (SPX vs −ΔDGS10, 60d)",
      sourceUrl: meta.sourceUrl,
      ...stats,
      status: "ok",
    };
    console.log(`  STOCK_BOND_CORR… ok  asOf=${stats.asOf}  r=${stats.latest?.toFixed?.(3)}`);
  } catch (e) {
    console.log(`  STOCK_BOND_CORR FAIL  ${e.message}`);
    errors.push({ id: "STOCK_BOND_CORR", error: String(e.message || e) });
  }

  // Derived: credit impulse = Δ(YoY% of TOTLL) over ~1y, in percentage points
  try {
    const totll = JSON.parse(await fs.readFile(path.join(HIST, "TOTLL.json"), "utf8"));
    const pts = [...(totll.points || [])].sort((a, b) => a.date.localeCompare(b.date));
    const yoy = [];
    let j = 0;
    for (let i = 0; i < pts.length; i++) {
      const end = Date.parse(pts[i].date + "T00:00:00Z");
      const target = end - 365.25 * 86400000;
      const targetIso = new Date(target).toISOString().slice(0, 10);
      while (j + 1 < i && pts[j + 1].date <= targetIso) j++;
      const base = pts[j];
      if (!base || base.date > targetIso || !base.value) continue;
      // Prefer nearest print within ~3 weeks of the 1y mark
      const baseT = Date.parse(base.date + "T00:00:00Z");
      if (Math.abs(end - baseT - 365.25 * 86400000) > 21 * 86400000) continue;
      yoy.push({
        date: pts[i].date,
        value: ((pts[i].value - base.value) / Math.abs(base.value)) * 100,
      });
    }
    const impulse = [];
    let k = 0;
    for (let i = 0; i < yoy.length; i++) {
      const end = Date.parse(yoy[i].date + "T00:00:00Z");
      const targetIso = new Date(end - 365.25 * 86400000).toISOString().slice(0, 10);
      while (k + 1 < i && yoy[k + 1].date <= targetIso) k++;
      const base = yoy[k];
      if (!base || base.date > targetIso) continue;
      const baseT = Date.parse(base.date + "T00:00:00Z");
      if (Math.abs(end - baseT - 365.25 * 86400000) > 28 * 86400000) continue;
      impulse.push({ date: yoy[i].date, value: yoy[i].value - base.value });
    }
    if (impulse.length < 24) throw new Error(`thin impulse history (${impulse.length})`);
    await writeHistory(
      "CREDIT_IMPULSE",
      { id: "CREDIT_IMPULSE", source: "derived", points: impulse },
      lengthLedger
    );
    const meta = catalog.series.find((x) => x.id === "CREDIT_IMPULSE");
    const impulseMerged = JSON.parse(
      await fs.readFile(path.join(HIST, "CREDIT_IMPULSE.json"), "utf8")
    );
    const stats = computeStats(impulseMerged.points, meta);
    results.CREDIT_IMPULSE = {
      id: "CREDIT_IMPULSE",
      name: meta.name,
      layer: meta.street || "liquidity",
      street: meta.street || "liquidity",
      causal: meta.causal || "liquidity",
      units: meta.units,
      freq: "weekly",
      sign: 1,
      light: meta.light || null,
      impulseLight: meta.impulseLight || "liquidity",
      weight: meta.weight || 1,
      note: meta.note,
      sub: meta.sub || "Δ bank-credit YoY",
      search: meta.search || "CREDIT_IMPULSE",
      freshness: "live",
      source: "derived (Δ YoY TOTLL)",
      sourceUrl: meta.sourceUrl,
      ...stats,
      status: "ok",
    };
    console.log(
      `  CREDIT_IMPULSE… ok  asOf=${stats.asOf}  ${stats.latest?.toFixed?.(2)} pp`
    );
  } catch (e) {
    console.log(`  CREDIT_IMPULSE FAIL  ${e.message}`);
    errors.push({ id: "CREDIT_IMPULSE", error: String(e.message || e) });
  }

  // Derived: China credit impulse = 4Q change in BIS credit/GDP (pp of GDP).
  // Monthly TSF is the Street series but free history only reaches 2015 — too
  // short to band or to sit in the 2003 archive. FRED QCNPAM770A is the free
  // long sample.
  try {
    const raw = JSON.parse(await fs.readFile(path.join(HIST, "CHINA_CREDIT_GDP.json"), "utf8"));
    const pts = [...(raw.points || [])]
      .filter((p) => p?.date && Number.isFinite(p.value))
      .sort((a, b) => a.date.localeCompare(b.date));
    const impulse = [];
    for (let i = 4; i < pts.length; i++) {
      // Quarterly prints — four steps ≈ one year.
      const prev = pts[i - 4];
      if (!prev || !Number.isFinite(prev.value)) continue;
      impulse.push({ date: pts[i].date, value: pts[i].value - prev.value });
    }
    if (impulse.length < 24) throw new Error(`thin China impulse history (${impulse.length})`);
    await writeHistory(
      "CHINA_CREDIT_IMPULSE",
      { id: "CHINA_CREDIT_IMPULSE", source: "derived", points: impulse },
      lengthLedger
    );
    const meta = catalog.series.find((x) => x.id === "CHINA_CREDIT_IMPULSE");
    const impulseMerged = JSON.parse(
      await fs.readFile(path.join(HIST, "CHINA_CREDIT_IMPULSE.json"), "utf8")
    );
    const stats = computeStats(impulseMerged.points, meta);
    results.CHINA_CREDIT_IMPULSE = {
      id: "CHINA_CREDIT_IMPULSE",
      name: meta.name,
      layer: meta.street || "liquidity",
      street: meta.street || "liquidity",
      causal: meta.causal || "liquidity",
      units: meta.units,
      freq: "quarterly",
      sign: 1,
      light: null,
      weight: Math.max(1, Number(meta.weight) || 1),
      note: meta.note,
      sub: meta.sub || "4Q Δ China credit/GDP",
      search: meta.search || "CHINA_CREDIT_IMPULSE",
      freshness: "lagged",
      source: "derived (BIS credit/GDP via FRED)",
      sourceUrl: meta.sourceUrl,
      impulseLight: meta.impulseLight || "liquidity",
      ...stats,
      status: "ok",
    };
    console.log(
      `  CHINA_CREDIT_IMPULSE… ok  asOf=${stats.asOf}  ${stats.latest?.toFixed?.(2)} pp`
    );
  } catch (e) {
    console.log(`  CHINA_CREDIT_IMPULSE FAIL  ${e.message}`);
    errors.push({ id: "CHINA_CREDIT_IMPULSE", error: String(e.message || e) });
  }

  // Derived: nominal − real GDP YoY (pp) — price heat in the expansion
  try {
    const nom = JSON.parse(await fs.readFile(path.join(HIST, "GDP.json"), "utf8"));
    const real = JSON.parse(await fs.readFile(path.join(HIST, "GDPC1.json"), "utf8"));
    const aligned = alignWeeklyApprox(nom.points || [], real.points || []);
    const points = aligned
      .filter((r) => Number.isFinite(r.a) && Number.isFinite(r.b))
      .map((r) => ({ date: r.date, value: r.a - r.b }));
    if (points.length < 8) throw new Error(`thin nom−real history (${points.length})`);
    await writeHistory(
      "NOM_REAL_SPREAD",
      { id: "NOM_REAL_SPREAD", source: "derived", points },
      lengthLedger
    );
    const meta = catalog.series.find((x) => x.id === "NOM_REAL_SPREAD");
    const nomMerged = JSON.parse(
      await fs.readFile(path.join(HIST, "NOM_REAL_SPREAD.json"), "utf8")
    );
    const stats = computeStats(nomMerged.points, meta);
    results.NOM_REAL_SPREAD = {
      id: "NOM_REAL_SPREAD",
      name: meta.name,
      layer: meta.street || "growth",
      street: meta.street || "growth",
      causal: meta.causal || "labels",
      units: meta.units,
      freq: "quarterly",
      sign: 1,
      light: null,
      weight: 1,
      note: meta.note,
      sub: meta.sub || "GDP YoY − real GDP YoY",
      search: meta.search || "NOM_REAL_SPREAD",
      freshness: "lagged",
      source: "derived (nominal − real GDP YoY)",
      sourceUrl: meta.sourceUrl,
      ...stats,
      status: "ok",
    };
    console.log(
      `  NOM_REAL_SPREAD… ok  asOf=${stats.asOf}  ${stats.latest?.toFixed?.(2)} pp`
    );
  } catch (e) {
    console.log(`  NOM_REAL_SPREAD FAIL  ${e.message}`);
    errors.push({ id: "NOM_REAL_SPREAD", error: String(e.message || e) });
  }

  // Derived: S&P earnings yield minus 10y real yield — Fed-model ERP with TIPS.
  try {
    const ey = JSON.parse(await fs.readFile(path.join(HIST, "SPX_EY.json"), "utf8"));
    const real = JSON.parse(await fs.readFile(path.join(HIST, "DFII10.json"), "utf8"));
    const realPts = [...(real.points || [])].sort((a, b) => a.date.localeCompare(b.date));
    let ri = 0;
    const points = [];
    for (const p of ey.points || []) {
      while (ri + 1 < realPts.length && realPts[ri + 1].date <= p.date) ri++;
      if (!realPts[ri] || realPts[ri].date > p.date) continue;
      if (!Number.isFinite(p.value) || !Number.isFinite(realPts[ri].value)) continue;
      points.push({ date: p.date, value: p.value - realPts[ri].value });
    }
    if (points.length < 100) throw new Error(`thin ERP overlap (${points.length})`);
    await emitDerived("EQUITY_ERP", points, "derived (S&P earnings yield − 10y real)");
  } catch (e) {
    console.log(`  EQUITY_ERP FAIL  ${e.message}`);
    errors.push({ id: "EQUITY_ERP", error: String(e.message || e) });
  }

  // Derived: CFTC gold non-commercial net % of OI as a 156-week COT index (0–100).
  // FuturesBench republishes the legacy futures-only report; contract counts drift
  // with open interest, so only the lookback index carries a fixed band.
  try {
    const url = "https://futuresbench.com/data/cot/gold.csv";
    const res = await fetch(url, {
      headers: { "User-Agent": "GlobalFlows/0.1 (+https://markmaga.com)", Accept: "text/csv" },
    });
    if (!res.ok) throw new Error(`FuturesBench gold COT ${res.status}`);
    const text = await res.text();
    const rows = [];
    for (const line of text.trim().split(/\r?\n/).slice(1)) {
      const parts = line.split(",");
      if (parts.length < 6) continue;
      const date = parts[0].trim();
      const pct = Number(parts[5]);
      if (!date || !Number.isFinite(pct)) continue;
      rows.push({ date, value: pct });
    }
    rows.sort((a, b) => a.date.localeCompare(b.date));
    if (rows.length < 200) throw new Error(`thin gold COT (${rows.length})`);
    const WIN = 156; // ~3y of weekly prints
    const points = [];
    for (let i = 0; i < rows.length; i++) {
      const from = Math.max(0, i - WIN + 1);
      const window = rows.slice(from, i + 1).map((p) => p.value);
      const lo = Math.min(...window);
      const hi = Math.max(...window);
      const span = hi - lo;
      const idx = span > 1e-9 ? ((rows[i].value - lo) / span) * 100 : 50;
      points.push({ date: rows[i].date, value: idx });
    }
    // Index needs a full window before it means anything.
    const ready = points.slice(WIN - 1);
    if (ready.length < 100) throw new Error(`thin gold COT index (${ready.length})`);
    await emitDerived(
      "GOLD_COT",
      ready,
      "derived (CFTC gold NC % OI, 156w COT index via FuturesBench)"
    );
  } catch (e) {
    console.log(`  GOLD_COT FAIL  ${e.message}`);
    errors.push({ id: "GOLD_COT", error: String(e.message || e) });
  }

  // Spark bundle: the chart column only ever draws the last year, so ship a
  // trimmed bundle instead of the full per-series history. The history folder is
  // ~18MB and stays out of git; this is the file the deployed app actually reads.
  try {
    const SPARK_DAYS = 400;
    const bundle = {};
    let points = 0;
    for (const s of catalog.series) {
      let hist;
      try {
        hist = JSON.parse(await fs.readFile(path.join(HIST, `${s.id}.json`), "utf8"));
      } catch {
        continue;
      }
      const all = hist.points || [];
      if (!all.length) continue;
      const end = Date.parse(all[all.length - 1].date + "T00:00:00Z");
      const cut = new Date(end - SPARK_DAYS * 86400000).toISOString().slice(0, 10);
      const trimmed = all
        .filter((p) => p.date >= cut && Number.isFinite(p.value))
        .map((p) => ({ date: p.date, value: Number(p.value.toPrecision(6)) }));
      if (trimmed.length < 2) continue;
      bundle[s.id] = trimmed;
      points += trimmed.length;
    }
    const out = { generatedAt: new Date().toISOString(), days: SPARK_DAYS, series: bundle };
    await fs.writeFile(path.join(ROOT, "data", "sparks.json"), JSON.stringify(out));
    const kb = Math.round((await fs.stat(path.join(ROOT, "data", "sparks.json"))).size / 1024);
    console.log(
      `  sparks.json… ok  ${Object.keys(bundle).length} series  ${points} points  ${kb}KB`
    );
  } catch (e) {
    console.log(`  sparks.json FAIL  ${e.message}`);
    errors.push({ id: "SPARKS", error: String(e.message || e) });
  }

  applyRealRateAnchors(results);

  for (const [id, row] of Object.entries(priorSeries)) {
    if (!results[id]) results[id] = row;
  }

  let lightDist = null;
  try {
    lightDist = await loadLightDist();
  } catch (e) {
    console.log(`  light-dist… missing (${e.message}) — lights use uncalibrated raw until calibrate:lights`);
  }

  const lights = buildLights({
    series: results,
    lightsMeta: catalog.lights,
    lightDist,
  });
  attachImpulse(lights, { series: results }, DEFAULT_IMPULSE);

  const liq = lights.liquidity;
  const risk = lights.risk;
  const growth = lights.growth;
  const infl = lights.inflation;
  const goldDir = results.GOLD?.impulse?.[DEFAULT_IMPULSE]?.dir;
  const btcDir = results.BTC?.impulse?.[DEFAULT_IMPULSE]?.dir;
  const headSc = results.CPIAUCSL?.anchor?.score;
  const coreSc = results.CPILFESL?.anchor?.score;
  const disagreements = [];
  if (liq?.state && goldDir) {
    if (liq.state === "easing" && goldDir === "down") {
      disagreements.push({
        kind: "liquidity_vs_gold",
        text: "Liquidity easing, gold not confirming",
      });
    }
    if (liq.state === "tight" && goldDir === "up") {
      disagreements.push({
        kind: "liquidity_vs_gold",
        text: "Liquidity tightening, gold firm anyway",
      });
    }
  }
  if (liq?.state && btcDir) {
    if (liq.state === "easing" && btcDir === "down") {
      disagreements.push({
        kind: "liquidity_vs_btc",
        text: "Liquidity easing, BTC not confirming",
      });
    }
    if (liq.state === "tight" && btcDir === "up") {
      disagreements.push({
        kind: "liquidity_vs_btc",
        text: "Liquidity tightening, BTC firm anyway",
      });
    }
  }
  if (liq?.state === "tight" && risk?.state === "easing") {
    disagreements.push({
      kind: "liquidity_vs_risk",
      text: "Liquidity tightening, risk still on",
    });
  }
  if (liq?.state === "easing" && risk?.state === "tight") {
    disagreements.push({
      kind: "liquidity_vs_risk",
      text: "Liquidity easing, risk still off",
    });
  }
  if (headSc != null && coreSc != null && headSc > 0.45 && coreSc < -0.45) {
    disagreements.push({
      kind: "inflation_headline_vs_core",
      text: "Headline CPI hot, core cold",
    });
  } else if (headSc != null && coreSc != null && headSc < -0.45 && coreSc > 0.45) {
    disagreements.push({
      kind: "inflation_headline_vs_core",
      text: "Headline CPI cold, core hot",
    });
  }
  if (growth?.state === "easing" && infl?.state === "tight") {
    disagreements.push({
      kind: "growth_vs_inflation",
      text: "Growth strong, inflation cold",
    });
  }
  if (growth?.state === "tight" && infl?.state === "easing") {
    disagreements.push({
      kind: "growth_vs_inflation",
      text: "Growth soft, inflation hot",
    });
  }
  const pceSc = results.PCEPILFE?.anchor?.score;
  const beiSc = results.T5YIFR?.anchor?.score;
  if (pceSc != null && beiSc != null && pceSc > 0.45 && beiSc <= 0.45 && beiSc >= -0.45) {
    disagreements.push({
      kind: "inflation_pce_vs_5y5y",
      text: "Core PCE hot, 5y5y anchored",
    });
  } else if (pceSc != null && beiSc != null && pceSc > 0.45 && beiSc < -0.45) {
    disagreements.push({
      kind: "inflation_pce_vs_5y5y",
      text: "Core PCE hot, 5y5y cold",
    });
  } else if (pceSc != null && beiSc != null && pceSc < -0.45 && beiSc > 0.45) {
    disagreements.push({
      kind: "inflation_pce_vs_5y5y",
      text: "Core PCE cold, 5y5y hot",
    });
  }

  const snapshot = {
    generatedAt: new Date().toISOString(),
    catalogTitle: catalog.title,
    defaultGroup: catalog.defaultGroup || "street",
    layers: catalog.layers,
    street: catalog.street || catalog.layers,
    causal: catalog.causal || null,
    lightsMeta: catalog.lights,
    lightDist,
    lights,
    disagreements,
    series: results,
    errors,
    formula: {
      lights:
        "Regime components = weighted mean of voter anchors (related series share a group first). Flow series can move the chevron only. 1w/2w/1m = impulse only. Score >+0.45 / <−0.45 paints the reading. Inflation upside = hot vs ~2%.",
      netLiquidity: "WALCL(bn) − TGA − ON RRP",
      stockBondCorr: "60d Pearson of SPX returns vs −ΔDGS10",
    },
  };

  await fs.writeFile(OUT, JSON.stringify(snapshot, null, 2));
  // Also copy for static serve from root
  await fs.writeFile(path.join(ROOT, "snapshot.json"), JSON.stringify(snapshot, null, 2));

  lengthLedger.updatedAt = new Date().toISOString();
  await fs.writeFile(LENGTHS, JSON.stringify(lengthLedger, null, 2) + "\n");

  const ok = Object.values(results).filter((r) => r.status === "ok").length;
  const empty = Object.values(results).filter((r) => r.status !== "ok").length;
  console.log(`\nDone. ok=${ok} empty=${empty} → data/snapshot.json`);
  if (preservedTotal) {
    console.log(
      `Append-only merge kept ${preservedTotal} older point(s) that the live feed no longer returns.`
    );
  }
  console.log(`History high-water marks → data/history-lengths.json`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
