import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vlmConfig, vlmRead, type VlmConfig } from "./vlm";

let dir: string;
let small: string;
let big: string;
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "vlm-"));
  small = path.join(dir, "small.png");
  big = path.join(dir, "big.png");
  await sharp({ create: { width: 20, height: 10, channels: 3, background: "#fff" } }).png().toFile(small);
  await sharp({ create: { width: 3200, height: 800, channels: 3, background: "#fff" } }).png().toFile(big);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cfg: VlmConfig = { url: "http://vlm.test", model: "m", apiKey: "k", timeoutMs: 50 };
const ok = (content: string) => (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })) as unknown as typeof fetch;

describe("vlmConfig", () => {
  it("is null without VLM_SERVICE_URL", () => expect(vlmConfig({})).toBeNull());
  it("applies defaults", () => {
    expect(vlmConfig({ VLM_SERVICE_URL: "http://x/" })).toEqual({ url: "http://x", model: "Qwen/Qwen2.5-VL-7B-Instruct-AWQ", apiKey: null, timeoutMs: 120000 });
  });
});

describe("vlmRead", () => {
  it("parses typed values and drops nulls", async () => {
    const r = await vlmRead([small], ["energyCharge", "billingMonth", "dueDate"], "AEML", cfg, ok('{"energyCharge":"6,236.64","billingMonth":"MAR-26","dueDate":null}'));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.values).toEqual({ energyCharge: 6236.64, billingMonth: "2026-03" });
  });

  it("times out on a stub that ignores the signal and never settles", async () => {
    const t = Date.now();
    const r = await vlmRead([small], ["energyCharge"], null, cfg, (() => new Promise(() => {})) as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: false, reason: "vlm_unavailable" });
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("aborts an abort-aware stub", async () => {
    let aborted = false;
    const stub = ((_u: string, init: RequestInit) => new Promise((_, rej) => {
      init.signal?.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); });
    })) as unknown as typeof fetch;
    const r = await vlmRead([small], ["energyCharge"], null, cfg, stub);
    expect(r).toMatchObject({ ok: false, reason: "vlm_unavailable" });
    expect(aborted).toBe(true);
  });

  it("times out when the body never arrives", async () => {
    const stub = (async () => ({ ok: true, text: () => new Promise(() => {}) })) as unknown as typeof fetch;
    const r = await vlmRead([small], ["energyCharge"], null, cfg, stub);
    expect(r).toMatchObject({ ok: false, reason: "vlm_unavailable" });
  });

  it("maps non-2xx and network errors to vlm_unavailable", async () => {
    expect(await vlmRead([small], ["energyCharge"], null, cfg, (async () => new Response("x", { status: 503 })) as unknown as typeof fetch)).toMatchObject({ ok: false, reason: "vlm_unavailable" });
    expect(await vlmRead([small], ["energyCharge"], null, cfg, (async () => { throw new Error("down"); }) as unknown as typeof fetch)).toMatchObject({ ok: false, reason: "vlm_unavailable" });
  });

  it("maps non-JSON output to vlm_bad_output", async () => {
    expect(await vlmRead([small], ["energyCharge"], null, cfg, ok("not json"))).toMatchObject({ ok: false, reason: "vlm_bad_output" });
  });

  it("sends one scaled PNG per page (max 5), only the asked keys, labels and auth", async () => {
    let body: any;
    let headers: any;
    const stub = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      headers = init.headers;
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await vlmRead([big, small, small, small, small, small, small], ["energyCharge", "dueDate"], "AEML", { ...cfg, timeoutMs: 5000 }, stub);
    expect(r.ok).toBe(true);
    const parts = body.messages[0].content;
    const imgs = parts.filter((p: any) => p.type === "image_url");
    expect(imgs).toHaveLength(5);
    expect(body.response_format.json_schema.schema.required).toEqual(["energyCharge", "dueDate"]);
    expect(Object.keys(body.response_format.json_schema.schema.properties)).toEqual(["energyCharge", "dueDate"]);
    expect(headers.Authorization).toBe("Bearer k");
    expect(parts[0].text).toContain("- energyCharge:");
    const b64 = imgs[0].image_url.url.replace("data:image/png;base64,", "");
    const meta = await sharp(Buffer.from(b64, "base64")).metadata();
    expect(meta.format).toBe("png");
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1600);
  });
});
