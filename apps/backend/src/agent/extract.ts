import { prisma, type DocumentType, type ReviewState } from "db";
import { parsePdfFile } from "../pdf.ts";
import { getExpectedFields, type ExpectedFieldSpec } from "./expectedFields.ts";
import { callOpenRouterJson } from "./openrouter.ts";
import { isEvidenceVerbatim, normalizeForComparison } from "./evidence.ts";

interface LlmExtractedField {
  fieldKey: string;
  value: string | null;
  evidence: string | null;
  gapReason: string | null;
}

interface LlmExtractionPayload {
  fields: LlmExtractedField[];
}

function buildPrompts(
  docType: DocumentType,
  fields: ExpectedFieldSpec[],
  parsedText: string
): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    "You are a precision document extraction engine.",
    "Extract ONLY facts explicitly stated in the provided document text. Never guess or infer.",
    "For every extracted value, you MUST provide an exact verbatim quote copied character-for-character from the document text as 'evidence'.",
    "If a field is not present or cannot be verified verbatim in the document text, set 'value' to null, 'evidence' to null, and provide a concise 'gapReason'.",
    "Return strictly valid JSON with the shape:",
    '{ "fields": [ { "fieldKey": string, "value": string | null, "evidence": string | null, "gapReason": string | null } ] }',
  ].join("\n");

  const fieldLines = fields
    .map((f) => {
      const details = [f.label, f.description].filter(Boolean).join(" — ");
      return details ? `- ${f.key} (${details})` : `- ${f.key}`;
    })
    .join("\n");

  const userPrompt = [
    `Document Type: ${docType}`,
    "",
    "Expected Fields (return one entry per fieldKey):",
    fieldLines,
    "",
    "Document Text:",
    "<<<DOCUMENT>>>",
    parsedText,
    "<<<END_DOCUMENT>>>",
  ].join("\n");

  return { systemPrompt, userPrompt };
}

function parseLlmJson(rawContent: string): LlmExtractedField[] {
  const parsed = JSON.parse(rawContent) as Partial<LlmExtractionPayload>;
  if (!parsed || !Array.isArray(parsed.fields)) {
    throw new Error("LLM response JSON is missing a 'fields' array");
  }

  return parsed.fields.map((item) => ({
    fieldKey: String(item.fieldKey ?? "").trim(),
    value:
      item.value === null ||
        item.value === undefined ||
        String(item.value).trim() === ""
        ? null
        : String(item.value).trim(),
    evidence:
      item.evidence === null ||
        item.evidence === undefined ||
        String(item.evidence).trim() === ""
        ? null
        : String(item.evidence).trim(),
    gapReason:
      item.gapReason === null ||
        item.gapReason === undefined ||
        String(item.gapReason).trim() === ""
        ? null
        : String(item.gapReason).trim(),
  }));
}

function isEvidenceUnchanged(
  prevEvidence: string | null,
  nextEvidence: string | null,
  prevValue: string | null,
  nextValue: string | null
): boolean {
  // Both have verbatim evidence quotes: compare normalized passages so reflows don't break matching
  if (prevEvidence && nextEvidence) {
    return (
      normalizeForComparison(prevEvidence) ===
      normalizeForComparison(nextEvidence)
    );
  }

  // Both are gaps (no evidence and no value)
  if (!prevEvidence && !nextEvidence && prevValue === null && nextValue === null) {
    return true;
  }

  return false;
}

export async function extractDocumentVersion(versionId: string) {
  const version = await prisma.documentVersion.findUnique({
    where: { id: versionId },
    include: { document: true },
  });

  if (!version) {
    throw new Error(`DocumentVersion ${versionId} not found`);
  }

  // Idempotency guard: never duplicate values for an already extracted version
  if (version.status === "extracted") {
    return { skipped: true, versionId };
  }

  await prisma.documentVersion.update({
    where: { id: version.id },
    data: { status: "extracting", error: null },
  });

  try {
    // 1. Ensure parsedText exists in Postgres (parse PDF on demand if not already parsed)
    let parsedText = version.parsedText;
    if (!parsedText) {
      const parsed = await parsePdfFile(version.filePath);
      parsedText = parsed.text;
      await prisma.documentVersion.update({
        where: { id: version.id },
        data: { parsedText },
      });
    }

    // 2. Load expected fields & build prompts
    const expectedFields = getExpectedFields(version.document.type);
    const { systemPrompt, userPrompt } = buildPrompts(
      version.document.type,
      expectedFields,
      parsedText
    );
    const combinedPrompt = `[SYSTEM]\n${systemPrompt}\n\n[USER]\n${userPrompt}`;

    // 3. Call OpenRouter LLM
    const { model, rawContent } = await callOpenRouterJson({
      systemPrompt,
      userPrompt,
    });

    const llmFields = parseLlmJson(rawContent);
    const llmByKey = new Map(llmFields.map((f) => [f.fieldKey, f]));

    // 4. Look up latest prior extracted version (for v2+ review carry-over)
    const previousVersion =
      version.versionNumber > 1
        ? await prisma.documentVersion.findFirst({
          where: {
            documentId: version.documentId,
            versionNumber: { lt: version.versionNumber },
            status: "extracted",
          },
          orderBy: { versionNumber: "desc" },
          include: {
            values: {
              include: {
                reviews: {
                  orderBy: { createdAt: "desc" },
                  take: 1,
                },
              },
            },
          },
        })
        : null;

    const prevValueByKey = new Map(
      (previousVersion?.values ?? []).map((v) => [v.fieldKey, v])
    );

    // 5. Hallucination defense + carry-over calculation per expected field
    const preparedFields = expectedFields.map((spec) => {
      const found = llmByKey.get(spec.key);
      let value: string | null = null;
      let evidence: string | null = null;
      let gapReason: string | null = null;

      if (!found || found.value === null) {
        gapReason = found?.gapReason || "Field not found in document text";
      } else if (!isEvidenceVerbatim(parsedText, found.evidence)) {
        gapReason =
          "Rejected: LLM evidence quote was not found verbatim in parsed document text";
      } else {
        value = found.value;
        evidence = found.evidence;
      }

      const prev = prevValueByKey.get(spec.key);
      const prevReview = prev?.reviews[0] ?? null;

      let reviewState: ReviewState = "pending";
      let carriedOver = false;
      const previousValueId = prev?.id ?? null;
      let carriedReviewData: {
        action: "approve" | "correct";
        correctedValue: string | null;
        note: string | null;
        carriedFromReviewId: string;
      } | null = null;

      if (prev) {
        const unchanged = isEvidenceUnchanged(
          prev.evidence,
          evidence,
          prev.value,
          value
        );

        if (unchanged && prev.reviewState !== "pending" && prevReview) {
          reviewState = prev.reviewState;
          carriedOver = true;
          carriedReviewData = {
            action: prevReview.action,
            correctedValue: prevReview.correctedValue,
            note: prevReview.note,
            carriedFromReviewId: prevReview.id,
          };
        }
      }

      return {
        valueData: {
          versionId: version.id,
          fieldKey: spec.key,
          value,
          evidence,
          gapReason,
          reviewState,
          carriedOver,
          previousValueId,
        },
        carriedReviewData,
      };
    });

    const parsedRawJson = JSON.parse(rawContent);

    // 6. Commit Extraction audit record, Value rows (+ carried-over Reviews), and status atomically
    await prisma.$transaction(async (tx) => {
      await tx.extraction.upsert({
        where: { versionId: version.id },
        update: {
          model,
          prompt: combinedPrompt,
          rawResponse: rawContent,
        },
        create: {
          versionId: version.id,
          model,
          prompt: combinedPrompt,
          rawResponse: rawContent,
        },
      });

      for (const item of preparedFields) {
        // Idempotent upsert-by-check using unique (versionId, fieldKey)
        const existing = await tx.value.findUnique({
          where: {
            versionId_fieldKey: {
              versionId: item.valueData.versionId,
              fieldKey: item.valueData.fieldKey,
            },
          },
        });

        if (existing) continue;

        const createdValue = await tx.value.create({
          data: item.valueData,
        });

        if (item.carriedReviewData) {
          await tx.review.create({
            data: {
              valueId: createdValue.id,
              action: item.carriedReviewData.action,
              correctedValue: item.carriedReviewData.correctedValue,
              note: item.carriedReviewData.note,
              carriedFromReviewId: item.carriedReviewData.carriedFromReviewId,
            },
          });
        }
      }

      await tx.documentVersion.update({
        where: { id: version.id },
        data: {
          status: "extracted",
          rawLlmResponse: parsedRawJson,
          error: null,
        },
      });
    });

    return {
      skipped: false,
      versionId: version.id,
      model,
      extractedCount: preparedFields.filter((f) => f.valueData.value !== null)
        .length,
      gapCount: preparedFields.filter((f) => f.valueData.value === null).length,
      carriedOverCount: preparedFields.filter((f) => f.valueData.carriedOver)
        .length,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    await prisma.documentVersion.update({
      where: { id: version.id },
      data: {
        status: "failed",
        error: message,
      },
    });

    throw err;
  }
}

