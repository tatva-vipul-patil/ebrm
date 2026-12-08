import { readFileSync } from "node:fs";
import path from "node:path";
import { groupLines, type OcrLine, type OcrWord } from "@/domain/ocr/tsv";
import { serviceLinesToWords, type ServiceLine } from "./paddle";

/** Test helper: OCR words of a committed PP-OCRv5 fixture (`__fixtures__/<file>`, key `page<n>`), numbered as `asPage`. */
export function paddleWords(file: string, page = 1, asPage = page): OcrWord[] {
  const raw = JSON.parse(readFileSync(path.join(__dirname, "../../domain/ocr/__fixtures__", file), "utf8")) as Record<string, ServiceLine[]>;
  return serviceLinesToWords(raw[`page${page}`], asPage);
}

export function paddleLines(file: string, page = 1): OcrLine[] {
  return groupLines(paddleWords(file, page));
}
