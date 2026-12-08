/**
 * Rewrites docs/label-synonyms.txt from src/domain/ocr/labels.json.   npm run labels:doc
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { renderLabelDoc } from "../src/domain/ocr/label-doc";

const OUT = path.resolve(__dirname, "..", "docs", "label-synonyms.txt");

writeFile(OUT, renderLabelDoc(), "utf8")
  .then(() => console.log(`written ${OUT}`))
  .catch((e) => { console.error(e); process.exit(1); });
