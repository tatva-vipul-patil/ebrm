// npm run ocr:docker — regenerate the committed Tesseract TSV fixtures from public/samples/*.png.
// 1. Normalise each sample exactly as the app pipeline does (sharp, on the host) into .ocr-work/.
// 2. docker build -f Dockerfile.ocr-dev -t ebrm-ocr-dev . &&
//    docker run --rm -v "<app dir>":/w -w /w ebrm-ocr-dev bash scripts/ocr-fixtures.sh
// Uses the absolute app path instead of $PWD so it works from PowerShell, cmd and bash alike.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./docker-run.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = spawnSync(process.execPath, [path.join(appDir, "node_modules/tsx/dist/cli.mjs"), path.join(appDir, "scripts/normalize-samples.ts")], { stdio: "inherit" });
if (tsx.status !== 0) process.exit(tsx.status ?? 1);
try {
  run(["build", "-f", path.join(appDir, "Dockerfile.ocr-dev"), "-t", "ebrm-ocr-dev", appDir]);
  run(["run", "--rm", "-v", `${appDir}:/w`, "-w", "/w", "ebrm-ocr-dev", "bash", "scripts/ocr-fixtures.sh"]);
} finally {
  rmSync(path.join(appDir, ".ocr-work"), { recursive: true, force: true });
}
