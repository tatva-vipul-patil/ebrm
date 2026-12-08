// npm run test:ocr — integration tests with the real Tesseract and poppler, in Docker (works from PowerShell,
// cmd and bash). Builds Dockerfile.test, then runs the OCR_IT Vitest suite and scripts/ocr-it.mjs inside it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./docker-run.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
run(["build", "-f", path.join(repo, "Dockerfile.test"), "-t", "ebrm-ocr:test", repo]);
run(["run", "--rm", "-e", "OCR_IT=1", "ebrm-ocr:test", "sh", "-c", "npx vitest run && node scripts/ocr-it.mjs"]);
