import fs from "node:fs";
import path from "node:path";
import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import cors from "cors";
import multer from "multer";
import { prisma, DocumentType, ReviewAction } from "db";
import { uploadPdf } from "./src/upload.ts";
import { enqueueExtraction, extractionQueue } from "./src/queue.ts";
import { parsePdfFile } from "./src/pdf.ts";
import { computeProgress } from "./src/progress.ts";

const app = express();
const PORT = Number(process.env.PORT) || 3001;

const VALID_DOCUMENT_TYPES = new Set<string>(Object.values(DocumentType));
const VALID_REVIEW_ACTIONS = new Set<string>(Object.values(ReviewAction));

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

app.get("/documents", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const documents = await prisma.document.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        documentVersions: {
          orderBy: { versionNumber: "desc" },
          take: 1,
          select: {
            id: true,
            versionNumber: true,
            status: true,
            filePath: true,
            error: true,
            createdAt: true,
            values: {
              select: {
                value: true,
                reviewState: true,
                carriedOver: true,
              },
            },
          },
        },
        _count: {
          select: { documentVersions: true },
        },
      },
    });

    const formatted = documents.map((doc) => {
      const latest = doc.documentVersions[0];
      return {
        id: doc.id,
        title: doc.title,
        type: doc.type,
        createdAt: doc.createdAt,
        versionCount: doc._count.documentVersions,
        currentVersion: latest
          ? {
              id: latest.id,
              versionNumber: latest.versionNumber,
              status: latest.status,
              filePath: latest.filePath,
              error: latest.error,
              createdAt: latest.createdAt,
              progress: computeProgress(latest.values),
            }
          : null,
      };
    });

    res.json({ documents: formatted });
  } catch (err) {
    next(err);
  }
});

app.get("/documents/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const requestedVersion =
      typeof req.query.version === "string" ? Number(req.query.version) : null;

    if (
      requestedVersion !== null &&
      (!Number.isInteger(requestedVersion) || requestedVersion < 1)
    ) {
      res
        .status(400)
        .json({ error: "Query parameter 'version' must be a positive integer" });
      return;
    }

    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        documentVersions: {
          orderBy: { versionNumber: "desc" },
          include: {
            values: {
              orderBy: { fieldKey: "asc" },
              include: {
                reviews: {
                  orderBy: { createdAt: "desc" },
                },
              },
            },
          },
        },
      },
    });

    if (!document) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    const selectedVersion =
      requestedVersion !== null
        ? document.documentVersions.find(
            (v) => v.versionNumber === requestedVersion
          )
        : document.documentVersions[0];

    if (!selectedVersion) {
      res.status(404).json({ error: `Version ${requestedVersion} not found` });
      return;
    }

    // Load previous-version values + latest reviews for diff display on v2+
    const previousValueIds = selectedVersion.values
      .map((v) => v.previousValueId)
      .filter((prevId): prevId is string => prevId !== null);

    const previousValues =
      previousValueIds.length > 0
        ? await prisma.value.findMany({
            where: { id: { in: previousValueIds } },
            include: {
              version: { select: { versionNumber: true } },
              reviews: {
                orderBy: { createdAt: "desc" },
                take: 1,
              },
            },
          })
        : [];

    const prevById = new Map(previousValues.map((pv) => [pv.id, pv]));

    const enrichedValues = selectedVersion.values.map((val) => {
      const prev = val.previousValueId
        ? prevById.get(val.previousValueId) ?? null
        : null;

      return {
        ...val,
        latestReview: val.reviews[0] ?? null,
        previousValue: prev
          ? {
              id: prev.id,
              versionNumber: prev.version.versionNumber,
              value: prev.value,
              evidence: prev.evidence,
              gapReason: prev.gapReason,
              reviewState: prev.reviewState,
              carriedOver: prev.carriedOver,
              latestReview: prev.reviews[0] ?? null,
            }
          : null,
      };
    });

    res.json({
      document: {
        id: document.id,
        title: document.title,
        type: document.type,
        createdAt: document.createdAt,
        versions: document.documentVersions.map((v) => ({
          id: v.id,
          versionNumber: v.versionNumber,
          status: v.status,
          createdAt: v.createdAt,
        })),
        currentVersion: {
          id: selectedVersion.id,
          versionNumber: selectedVersion.versionNumber,
          status: selectedVersion.status,
          filePath: selectedVersion.filePath,
          parsedText: selectedVersion.parsedText,
          error: selectedVersion.error,
          createdAt: selectedVersion.createdAt,
          progress: computeProgress(selectedVersion.values),
          values: enrichedValues,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get(
  "/documents/:id/progress",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.params.id as string;
      const requestedVersion =
        typeof req.query.version === "string" ? Number(req.query.version) : null;

      if (
        requestedVersion !== null &&
        (!Number.isInteger(requestedVersion) || requestedVersion < 1)
      ) {
        res
          .status(400)
          .json({ error: "Query parameter 'version' must be a positive integer" });
        return;
      }

      const document = await prisma.document.findUnique({
        where: { id },
        include: {
          documentVersions: {
            orderBy: { versionNumber: "desc" },
            include: {
              values: {
                select: {
                  value: true,
                  reviewState: true,
                  carriedOver: true,
                },
              },
            },
          },
        },
      });

      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const version =
        requestedVersion !== null
          ? document.documentVersions.find(
              (v) => v.versionNumber === requestedVersion
            )
          : document.documentVersions[0];

      if (!version) {
        res.status(404).json({ error: "Document version not found" });
        return;
      }

      const progress = computeProgress(version.values);

      res.json({
        documentId: document.id,
        versionId: version.id,
        versionNumber: version.versionNumber,
        status: version.status,
        ...progress,
      });
    } catch (err) {
      next(err);
    }
  }
);

app.post(
  "/documents",
  uploadPdf.single("file"),
  async (req: Request, res: Response, next: NextFunction) => {
    const uploadedFile = req.file;

    try {
      if (!uploadedFile) {
        res.status(400).json({ error: "A PDF file is required in field 'file'" });
        return;
      }

      const rawType =
        typeof req.body?.type === "string" ? req.body.type.trim() : "";
      if (!VALID_DOCUMENT_TYPES.has(rawType)) {
        fs.unlink(uploadedFile.path, () => {});
        res.status(400).json({
          error: `Invalid document type. Must be one of: ${Array.from(VALID_DOCUMENT_TYPES).join(", ")}`,
        });
        return;
      }

      const rawTitle =
        typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const title =
        rawTitle ||
        path.basename(
          uploadedFile.originalname,
          path.extname(uploadedFile.originalname)
        );

      const document = await prisma.document.create({
        data: {
          title,
          type: rawType as DocumentType,
          documentVersions: {
            create: {
              versionNumber: 1,
              filePath: uploadedFile.path,
              status: "queued",
            },
          },
        },
        include: {
          documentVersions: {
            orderBy: { versionNumber: "desc" },
            take: 1,
            select: {
              id: true,
              versionNumber: true,
              status: true,
              filePath: true,
              error: true,
              createdAt: true,
            },
          },
        },
      });

      const currentVersion = document.documentVersions[0] ?? null;

      if (currentVersion) {
        await enqueueExtraction(currentVersion.id);
      }

      res.status(201).json({
        document: {
          id: document.id,
          title: document.title,
          type: document.type,
          createdAt: document.createdAt,
          versionCount: 1,
          currentVersion: currentVersion
            ? { ...currentVersion, progress: computeProgress([]) }
            : null,
        },
      });
    } catch (err) {
      if (uploadedFile) {
        fs.unlink(uploadedFile.path, () => {});
      }
      next(err);
    }
  }
);

/**
 * Upload a new PDF version (v2, v3, ...) for an existing document.
 *
 * Concurrency policy (non-blocking queue + supersede-latest):
 * If the previous version is still 'queued' or 'extracting', we still accept
 * and enqueue the new version immediately so uploads are never blocked.
 * Older versions are never deleted and remain queryable via ?version=N; the new
 * version becomes the current version immediately and carries over reviews from
 * the latest prior 'extracted' version.
 */
app.post(
  "/documents/:id/versions",
  uploadPdf.single("file"),
  async (req: Request, res: Response, next: NextFunction) => {
    const uploadedFile = req.file;

    try {
      const id = req.params.id as string;

      if (!uploadedFile) {
        res.status(400).json({ error: "A PDF file is required in field 'file'" });
        return;
      }

      const document = await prisma.document.findUnique({
        where: { id },
        include: {
          documentVersions: {
            orderBy: { versionNumber: "desc" },
            take: 1,
          },
        },
      });

      if (!document) {
        fs.unlink(uploadedFile.path, () => {});
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const latest = document.documentVersions[0] ?? null;
      const nextVersionNumber = (latest?.versionNumber ?? 0) + 1;
      const inFlightPreviousVersion =
        latest && (latest.status === "queued" || latest.status === "extracting")
          ? latest.versionNumber
          : null;

      const newVersion = await prisma.documentVersion.create({
        data: {
          documentId: document.id,
          versionNumber: nextVersionNumber,
          filePath: uploadedFile.path,
          status: "queued",
        },
        select: {
          id: true,
          versionNumber: true,
          status: true,
          filePath: true,
          error: true,
          createdAt: true,
        },
      });

      await enqueueExtraction(newVersion.id);

      res.status(201).json({
        documentId: document.id,
        version: {
          ...newVersion,
          progress: computeProgress([]),
        },
        inFlightPreviousVersion,
      });
    } catch (err) {
      if (uploadedFile) {
        fs.unlink(uploadedFile.path, () => {});
      }
      next(err);
    }
  }
);

app.post(
  "/values/:id/review",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.params.id as string;
      const rawAction =
        typeof req.body?.action === "string" ? req.body.action.trim() : "";

      if (!VALID_REVIEW_ACTIONS.has(rawAction)) {
        res.status(400).json({
          error: `Invalid action. Must be one of: ${Array.from(VALID_REVIEW_ACTIONS).join(", ")}`,
        });
        return;
      }

      const action = rawAction as ReviewAction;
      const rawCorrected =
        typeof req.body?.correctedValue === "string"
          ? req.body.correctedValue.trim()
          : "";
      const rawNote =
        typeof req.body?.note === "string" ? req.body.note.trim() : "";
      const note = rawNote.length > 0 ? rawNote : null;

      if (action === "correct" && rawCorrected.length === 0) {
        res.status(400).json({
          error: "A non-empty 'correctedValue' is required when action is 'correct'",
        });
        return;
      }

      const existingValue = await prisma.value.findUnique({
        where: { id },
      });

      if (!existingValue) {
        res.status(404).json({ error: "Value not found" });
        return;
      }

      const nextReviewState = action === "approve" ? "approved" : "corrected";

      const result = await prisma.$transaction(async (tx) => {
        const review = await tx.review.create({
          data: {
            valueId: existingValue.id,
            action,
            correctedValue: action === "correct" ? rawCorrected : null,
            note,
          },
        });

        const updatedValue = await tx.value.update({
          where: { id: existingValue.id },
          data: {
            reviewState: nextReviewState,
            carriedOver: false,
          },
          include: {
            reviews: {
              orderBy: { createdAt: "desc" },
            },
          },
        });

        const versionValues = await tx.value.findMany({
          where: { versionId: existingValue.versionId },
          select: {
            value: true,
            reviewState: true,
            carriedOver: true,
          },
        });

        return {
          value: {
            ...updatedValue,
            latestReview: review,
          },
          review,
          progress: computeProgress(versionValues),
        };
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

app.post(
  "/documents/:id/parse",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.params.id as string;
      const requestedVersion =
        typeof req.query.version === "string" ? Number(req.query.version) : null;

      const document = await prisma.document.findUnique({
        where: { id },
        include: {
          documentVersions: {
            orderBy: { versionNumber: "desc" },
          },
        },
      });

      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const version =
        requestedVersion !== null
          ? document.documentVersions.find(
              (v) => v.versionNumber === requestedVersion
            )
          : document.documentVersions[0];

      if (!version) {
        res.status(404).json({ error: "Document version not found" });
        return;
      }

      try {
        const { text, totalPages } = await parsePdfFile(version.filePath);

        const updated = await prisma.documentVersion.update({
          where: { id: version.id },
          data: {
            parsedText: text,
            error: null,
          },
        });

        res.json({
          documentId: document.id,
          versionId: updated.id,
          versionNumber: updated.versionNumber,
          totalPages,
          parsedText: updated.parsedText,
        });
      } catch (parseErr) {
        const message =
          parseErr instanceof Error ? parseErr.message : "Failed to parse PDF";

        await prisma.documentVersion.update({
          where: { id: version.id },
          data: {
            status: "failed",
            error: message,
          },
        });

        res.status(422).json({
          error: "Failed to parse PDF",
          details: message,
        });
      }
    } catch (err) {
      next(err);
    }
  }
);

app.post(
  "/documents/:id/retry",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.params.id as string;

      const document = await prisma.document.findUnique({
        where: { id },
        include: {
          documentVersions: {
            orderBy: { versionNumber: "desc" },
            take: 1,
          },
        },
      });

      if (!document) {
        res.status(404).json({ error: "Document not found" });
        return;
      }

      const version = document.documentVersions[0];
      if (!version) {
        res.status(404).json({ error: "Document version not found" });
        return;
      }

      if (version.status === "extracted") {
        res.status(400).json({ error: "Document version is already extracted" });
        return;
      }

      // Clear any existing failed BullMQ job with this jobId before re-enqueueing
      const existingJob = await extractionQueue.getJob(version.id);
      if (existingJob) {
        await existingJob.remove().catch(() => {});
      }

      const updated = await prisma.documentVersion.update({
        where: { id: version.id },
        data: {
          status: "queued",
          error: null,
        },
      });

      await enqueueExtraction(updated.id);

      res.status(202).json({
        documentId: document.id,
        versionId: updated.id,
        versionNumber: updated.versionNumber,
        status: updated.status,
      });
    } catch (err) {
      next(err);
    }
  }
);

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not Found" });
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: err.message });
    return;
  }
  if (err.message === "Only PDF files are allowed") {
    res.status(400).json({ error: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal Server Error" });
});

app.listen(PORT, () => {
  console.log(`Backend server running on http://localhost:${PORT}`);
});
