import { z } from "zod";
import { BILL_VALUE_KEYS, type BillValues, type SupplierCode } from "@/domain/types";
import raw from "./labels.json";

/**
 * The label file (labels.json): which printed words name each field on each supplier's bill. Checked once at
 * import, so a typo (unknown field, unknown supplier, empty label) fails at startup with a clear message instead of
 * silently reading wrong values. templates.ts applies it on top of its built-in labels: a field listed in the file
 * takes its labels from the file.
 */

const SUPPLIERS = ["AEML", "TPCD", "BEST", "MSEDCL"] as const satisfies readonly SupplierCode[];

const label = z.string().trim().min(1, "empty label");
const supplierLabels = z.object({
  display: label,
  aliases: z.array(label).default([]),
  headerAliases: z.array(label).default([]),
}).strict();

const labelFile = z.object({
  about: z.string().optional(),
  version: z.literal(1),
  fields: z.partialRecord(
    z.enum(BILL_VALUE_KEYS as unknown as [keyof BillValues, ...(keyof BillValues)[]]),
    z.partialRecord(z.enum(SUPPLIERS), supplierLabels),
  ),
}).strict();

export type SupplierLabels = z.infer<typeof supplierLabels>;

function load(): z.infer<typeof labelFile> {
  const parsed = labelFile.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`src/domain/ocr/labels.json is invalid:\n${issues}`);
  }
  return parsed.data;
}

const FILE = load();

/** The file's labels for one field on one supplier's bill, or undefined when the file does not list them. */
export function fileLabels(supplier: SupplierCode, key: keyof BillValues): SupplierLabels | undefined {
  return FILE.fields[key]?.[supplier];
}
