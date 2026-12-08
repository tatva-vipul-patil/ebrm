import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { parseValue } from "@/domain/ocr/extract";
import { FIELD_TYPES, TEMPLATES, fieldLabels } from "@/domain/ocr/templates";
import type { Key } from "@/domain/truth/types";
import type { SupplierCode } from "@/domain/types";
import { MAX_PDF_PAGES } from "./raster";

export interface VlmConfig { url: string; model: string; apiKey: string | null; timeoutMs: number }

export type VlmRead =
  | { ok: true; values: Partial<Record<Key, string | number>>; ms: number }
  | { ok: false; reason: "vlm_unavailable" | "vlm_bad_output"; ms: number };

/** Longest side of a page image sent to the model. */
export const VLM_MAX_SIDE = 1600;

export function vlmConfig(env: Record<string, string | undefined> = process.env): VlmConfig | null {
  const url = env.VLM_SERVICE_URL?.trim().replace(/\/+$/, "");
  if (!url) return null;
  const t = Number(env.VLM_TIMEOUT_MS);
  return {
    url,
    model: env.VLM_MODEL?.trim() || "Qwen/Qwen2.5-VL-7B-Instruct-AWQ",
    apiKey: env.VLM_API_KEY?.trim() || null,
    timeoutMs: Number.isFinite(t) && t > 0 ? t : 120_000,
  };
}

function buildPrompt(keys: Key[], supplier: SupplierCode | null): string {
  const lines = keys.map((key) => {
    const tf = supplier ? TEMPLATES[supplier].fields.find((f) => f.key === key) : undefined;
    if (!tf) return `- ${key}: ${key}`;
    const labels = [...new Set([tf.display, ...fieldLabels(tf)])];
    return `- ${key}: ${tf.display} (also printed as: ${labels.join("; ")})`;
  });
  const who = supplier ? ` from ${TEMPLATES[supplier].name}` : "";
  return [
    `You read an Indian electricity bill${who}. Return JSON with exactly these keys. Copy each value as printed (digits, decimal point, minus or Cr for credits). Use null when the value is not printed. Do not compute or guess.`,
    ...lines,
  ].join("\n");
}

async function pageDataUrl(path: string): Promise<string> {
  const png = await sharp(await readFile(path), { failOn: "error" })
    .rotate()
    .resize({ width: VLM_MAX_SIDE, height: VLM_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

class Timeout extends Error {}

/** Asks the vision model for `keys`. Never throws: every failure becomes `{ ok: false }`. */
export async function vlmRead(
  pngPaths: string[],
  keys: Key[],
  supplier: SupplierCode | null,
  cfg: VlmConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<VlmRead> {
  const t0 = Date.now();
  const fail = (reason: "vlm_unavailable" | "vlm_bad_output"): VlmRead => ({ ok: false, reason, ms: Date.now() - t0 });
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Timeout());
    }, cfg.timeoutMs);
  });
  deadline.catch(() => {});

  const work = async (): Promise<VlmRead> => {
    let images: string[];
    try {
      images = await Promise.all(pngPaths.slice(0, MAX_PDF_PAGES).map(pageDataUrl));
    } catch {
      return fail("vlm_unavailable");
    }
    const body = {
      model: cfg.model,
      temperature: 0,
      max_tokens: 1500,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: buildPrompt(keys, supplier) },
          ...images.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "bill",
          schema: {
            type: "object",
            properties: Object.fromEntries(keys.map((k) => [k, { type: ["string", "null"] }])),
            required: keys,
          },
        },
      },
    };
    const res = await fetchImpl(`${cfg.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) return fail("vlm_unavailable");
    const text = await res.text();
    let parsed: unknown;
    try {
      const envelope = JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] };
      const content = envelope.choices?.[0]?.message?.content;
      if (typeof content !== "string") return fail("vlm_bad_output");
      parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      return fail("vlm_bad_output");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("vlm_bad_output");
    const values: Partial<Record<Key, string | number>> = {};
    for (const key of keys) {
      const raw = (parsed as Record<string, unknown>)[key];
      if (typeof raw !== "string" && typeof raw !== "number") continue;
      const v = parseValue(FIELD_TYPES[key], String(raw));
      if (v !== null) values[key] = v;
    }
    return { ok: true, values, ms: Date.now() - t0 };
  };

  try {
    return await Promise.race([work(), deadline]);
  } catch {
    return fail("vlm_unavailable");
  } finally {
    clearTimeout(timer);
  }
}
