import fs from "node:fs/promises";
import { extractText, getDocumentProxy } from "unpdf";

export interface ParsedPdfResult {
  text: string;
  totalPages: number;
}

export async function parsePdfFile(filePath: string): Promise<ParsedPdfResult> {
  const buffer = await fs.readFile(filePath);
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { totalPages, text } = await extractText(pdf, { mergePages: true });

  return {
    text: text.trim(),
    totalPages,
  };
}
