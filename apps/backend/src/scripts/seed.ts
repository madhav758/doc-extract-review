import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { prisma, DocumentType } from "db";
import { UPLOADS_DIR } from "../upload.ts";
import { enqueueExtraction, extractionQueue } from "../queue.ts";

const FIXTURES_DIR = path.resolve(import.meta.dir, "../../../../fixtures");
const DOCUMENTS_MANIFEST_PATH = path.join(FIXTURES_DIR, "documents.json");

interface RawVersionEntry {
  version?: number;
  versionNumber?: number;
  file?: string;
  filename?: string;
  path?: string;
}

interface RawDocumentEntry {
  id: string;
  type: string;
  title?: string;
  versions?: Array<string | RawVersionEntry>;
  file?: string;
}

function resolveFixturePdfPath(fileRef: string): string {
  const candidates = [
    path.resolve(FIXTURES_DIR, fileRef),
    path.resolve(FIXTURES_DIR, "documents", fileRef),
    path.resolve(FIXTURES_DIR, "documents", path.basename(fileRef)),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not find fixture PDF "${fileRef}" in ${FIXTURES_DIR} or ${path.join(FIXTURES_DIR, "documents")}`
  );
}

function pickVersionOneFile(entry: RawDocumentEntry): string {
  if (Array.isArray(entry.versions) && entry.versions.length > 0) {
    const v1 =
      entry.versions.find((v) => {
        if (typeof v === "string") return false;
        return (v.version ?? v.versionNumber) === 1;
      }) ?? entry.versions[0];

    if (typeof v1 === "string") {
      return v1;
    }

    const fileRef = v1?.file ?? v1?.filename ?? v1?.path;
    if (fileRef) return fileRef;
  }

  if (entry.file) {
    return entry.file;
  }

  throw new Error(`Document "${entry.id}" has no version 1 file in documents.json`);
}

async function main() {
  if (!fs.existsSync(DOCUMENTS_MANIFEST_PATH)) {
    console.error(
      `Missing ${DOCUMENTS_MANIFEST_PATH}.\nCopy fixtures/documents.json, fixtures/expected-fields.json, and fixtures/documents/*.pdf into the repo root first.`
    );
    process.exit(1);
  }

  const parsed = JSON.parse(
    fs.readFileSync(DOCUMENTS_MANIFEST_PATH, "utf-8")
  ) as RawDocumentEntry[] | { documents: RawDocumentEntry[] };

  const entries = Array.isArray(parsed) ? parsed : parsed.documents;
  if (!Array.isArray(entries)) {
    throw new Error("fixtures/documents.json must be an array or { documents: [...] }");
  }

  const validTypes = new Set<string>(Object.values(DocumentType));
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });

  let seeded = 0;
  let skipped = 0;

  for (const entry of entries) {
    if (!validTypes.has(entry.type)) {
      throw new Error(
        `Invalid document type "${entry.type}" for document "${entry.id}"`
      );
    }

    const existing = await prisma.document.findUnique({
      where: { id: entry.id },
    });

    if (existing) {
      console.log(`[seed] Skipping "${entry.id}" (already exists)`);
      skipped += 1;
      continue;
    }

    // Seed ONLY version 1 — v2 (e.g. invoice-001.v2.pdf) is intentionally left unseeded for re-extraction testing.
    const fileRef = pickVersionOneFile(entry);
    const sourcePath = resolveFixturePdfPath(fileRef);
    const destName = `${Date.now()}-${crypto.randomUUID()}.pdf`;
    const destPath = path.join(UPLOADS_DIR, destName);
    fs.copyFileSync(sourcePath, destPath);

    const created = await prisma.document.create({
      data: {
        id: entry.id,
        title: entry.title || entry.id,
        type: entry.type as DocumentType,
        documentVersions: {
          create: {
            versionNumber: 1,
            filePath: destPath,
            status: "queued",
          },
        },
      },
      include: {
        documentVersions: true,
      },
    });

    const v1 = created.documentVersions[0];
    if (v1) {
      await enqueueExtraction(v1.id);
    }

    console.log(
      `[seed] Seeded "${created.id}" (${created.type}) v1 from ${path.basename(sourcePath)} -> queued`
    );
    seeded += 1;
  }

  console.log(`[seed] Done. Seeded: ${seeded}, Skipped: ${skipped}`);
  await extractionQueue.close();
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("[seed] Failed:", err);
  await extractionQueue.close().catch(() => {});
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
