// Evidence capture for "photo pages date a photo in the member's time zone".
// Copy to tests/e2e/ and run: node node_modules/vitest/vitest.mjs run --project e2e tests/e2e/photo-pages-tz.e2e.test.ts
// EVIDENCE_PHOTO=<jpeg> uploads that file (default: a tiny JPEG stub). EVIDENCE_OUT=<dir> saves screenshots and videos. EVIDENCE_HOLD_MS=<ms> keeps the stack up and prints the page URLs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import type { NetworkState } from "../../packages/network/src/network.ts";
import { PHOTO_CONSENT } from "../../packages/platform/src/photos.ts";
import { pgAvailable, startStack, TURN_SECRET, type Stack } from "./harness.ts";
import { importE2ePlaywright } from "./playwright.ts";

const DAY = 86_400_000, HOUR = 3_600_000;
const phones = { lena: "+13105550122", milo: "+13105550123" } as const;
const out = process.env.EVIDENCE_OUT;
const hold = Number(process.env.EVIDENCE_HOLD_MS ?? 0);
let st: Stack, sql: SQL, seq = 0;

const turn = async (phone: string, text: string) => {
  const messageId = `photo-tz-${++seq}`;
  const body: TurnRequest = { messageId, channel: "blooio", from: phone, to: null, text, transport: "imessage", receivedAt: st.clock.now(), app: "slop" };
  const raw = JSON.stringify(body);
  const res = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) }, body: raw }));
  expect(res.status).toBe(200);
  st.clock.advance(60_000);
  return ((await res.json()) as { replies?: string[] }).replies?.join(" ") ?? "";
};
const join_ = async (phone: string, name: string, age: number) => {
  for (const text of ["slop.date", `${name}, ${age}, Los Angeles`, "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) await turn(phone, text);
  const [row] = await sql`select p.person_id, m.member_id from platform.phone_identities p join platform.memberships m on m.person_id = p.person_id and m.app_id = 'slop' where p.e164 = ${phone}`;
  return { personId: row!.person_id as string, memberId: row!.member_id as string };
};
const jpeg = process.env.EVIDENCE_PHOTO ? new Uint8Array(readFileSync(process.env.EVIDENCE_PHOTO)) : new Uint8Array();

beforeAll(async () => { if (pgAvailable) { st = await startStack({ allFiveCities: true }); sql = new SQL({ url: st.url, max: 2 }); } }, 180_000 + hold);
afterAll(async () => { await sql?.close(); await st?.close(); });

test.skipIf(!pgAvailable)("a Los Angeles member's photo added at 22:00 Pacific on the check page and the my photos page", async () => {
  const lena = await join_(phones.lena, "Lena", 29), milo = await join_(phones.milo, "Milo", 30);
  expect((await sql`select home_city from network.members where app_id='slop' and id=${lena.memberId}`)[0]!.home_city).toBe("la");
  await st.svc.runtimeFor("slop", "la")!.unitOfWork(n => {
    const s = n.exportState(), now = st.clock.now(), ids = [lena.memberId, milo.memberId];
    s.opps.push({ id: "photo-tz-lena-milo", origin: "engine", kind: "intro", category: "social", objective: "coffee", detail: "coffee", participants: ids, alternates: [], primed: [], status: ids.map(m => [m, "yes"]), explanations: {}, stage: "scheduled", deadline: now + 30 * DAY, createdAt: now, score: .8, generator: "fixture", components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 }, exploration: false, review: { queuedAt: now, deadline: now + 30 * DAY, decision: "approve", reviewer: "fixture" }, sameDay: false, contacted: ids, reminded: [], feedbackFrom: [], tags: [], replacements: 0 } as NetworkState["opps"][number]);
    n.importState(s);
  });
  st.clock.advance(((5 * HOUR - st.clock.now() % DAY) % DAY + DAY) % DAY);
  const addedAt = st.clock.now();
  const up = await st.svc.photos.upload(lena.personId, "slop", jpeg.length ? jpeg : Uint8Array.from([255, 216, 255, 218, 0, 2, 1, 255, 217]), PHOTO_CONSENT.version);
  expect(up.ok, JSON.stringify(up)).toBe(true);
  const local = (zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(addedAt);
  const sendText = "send Milo photo 1", sendReply = await turn(phones.lena, sendText);
  const mineText = "my photos", mineReply = await turn(phones.lena, mineText);
  const link = (reply: string, purpose: string) => {
    const m = new RegExp(`https://[^\\s/]+(/photos/${purpose}#[A-Za-z0-9_-]{43})`).exec(reply);
    expect(m, reply).toBeTruthy();
    return `${st.sites.slop.origin}${m![1]}`;
  };
  const flows = [
    { name: "check", text: sendText, reply: sendReply, url: link(sendReply, "check"), ready: /Check before you send/ },
    { name: "mine", text: mineText, reply: mineReply, url: link(mineReply, "mine"), ready: /Your photos/ },
  ];
  const summary: Record<string, unknown> = { addedAtUtc: new Date(addedAt).toISOString(), pacific: local("America/Los_Angeles"), eastern: local("America/New_York"), texts: flows.map(f => ({ text: f.text, reply: f.reply })) };
  if (hold) {
    console.log(JSON.stringify({ ...summary, check: flows[0]!.url, mine: flows[1]!.url }, null, 2));
    await new Promise(r => setTimeout(r, hold));
    return;
  }
  const { chromium } = await importE2ePlaywright();
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  try {
    for (const f of flows) {
      const viewport = { width: 390, height: 844 };
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: "light", locale: "en-US", timezoneId: "America/Los_Angeles",
        ...(out ? { recordVideo: { dir: join(out, `video-${f.name}`), size: { width: 780, height: 1688 } } } : {}) });
      await ctx.route("https://**/*", (r: any) => r.abort());
      const page = await ctx.newPage();
      const esc = (s: string) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
      await page.setContent(`<!doctype html><html><body style="margin:0;font:16px -apple-system,Helvetica,Arial,sans-serif;background:#f2f2f7;color:#111">
        <div style="padding:18px 16px 10px;text-align:center;border-bottom:1px solid #ddd;background:#fff"><b>Text thread</b><div style="font-size:12px;color:#666">Lena (slop:la), photo 1 added ${esc(summary.pacific as string)} Pacific</div></div>
        <div style="padding:16px;display:flex;flex-direction:column;gap:12px">
          <div id="me" style="align-self:flex-end;max-width:75%;background:#0a84ff;color:#fff;padding:10px 14px;border-radius:18px;opacity:0">${esc(f.text)}</div>
          <div id="them" style="align-self:flex-start;max-width:85%;background:#e5e5ea;padding:10px 14px;border-radius:18px;opacity:0;word-break:break-all">${esc(f.reply)}</div>
        </div></body></html>`);
      if (out) {
        await page.waitForTimeout(700);
        await page.evaluate(() => { document.getElementById("me")!.style.opacity = "1"; });
        await page.waitForTimeout(1300);
        await page.evaluate(() => { document.getElementById("them")!.style.opacity = "1"; });
        await page.waitForTimeout(2500);
      }
      const seen: string[] = [];
      page.on("response", (r: any) => seen.push(`${r.status()} ${new URL(r.url()).pathname}`));
      await page.goto(f.url);
      await page.getByText(f.ready).first().waitFor({ timeout: 15_000 }).catch(async (e: Error) => {
        throw Error(`${e.message}\n${f.reply}\n${seen.join("\n")}\n${await page.locator("body").innerText()}`);
      });
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(800);
      summary[f.name] = (await page.locator("body").innerText()).split("\n").filter(Boolean);
      if (out) { mkdirSync(out, { recursive: true }); await page.screenshot({ path: join(out, `${f.name}.png`) }); await page.waitForTimeout(3000); }
      await ctx.close();
    }
  } finally { await browser.close(); }
  if (out) writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
  expect(summary).toBeTruthy();
}, 180_000 + hold);
