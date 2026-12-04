import { prisma } from "db";
import { enqueueExtraction, extractionQueue } from "../queue.ts";

const QUEUED_GRACE_MS = 10_000; // 10 seconds
const EXTRACTING_STALE_MS = 2 * 60 * 1000; // 2 minutes

/**
 * Reconciles Postgres (system of record) against Redis/BullMQ (disposable queue).
 * If Redis was flushed (FLUSHALL) or a worker crashed mid-extraction, this finds
 * orphaned 'queued' or stale 'extracting' versions in Postgres and re-enqueues them.
 */
export async function reconcilePendingExtractions(): Promise<number> {
  const now = Date.now();
  const queuedCutoff = new Date(now - QUEUED_GRACE_MS);
  const extractingCutoff = new Date(now - EXTRACTING_STALE_MS);

  const candidates = await prisma.documentVersion.findMany({
    where: {
      OR: [
        { status: "queued", createdAt: { lt: queuedCutoff } },
        { status: "extracting", createdAt: { lt: extractingCutoff } },
      ],
    },
    select: { id: true, status: true },
  });

  let requeued = 0;

  for (const version of candidates) {
    const existingJob = await extractionQueue.getJob(version.id);
    const state = existingJob ? await existingJob.getState() : null;

    if (state === "waiting" || state === "active" || state === "delayed") {
      continue;
    }

    // Remove stale failed/completed job with the same jobId before re-enqueueing
    if (existingJob) {
      await existingJob.remove().catch(() => {});
    }

    if (version.status === "extracting") {
      await prisma.documentVersion.update({
        where: { id: version.id },
        data: { status: "queued", error: null },
      });
    }

    const ok = await enqueueExtraction(version.id);
    if (ok) {
      requeued += 1;
      console.log(`[reconciler] Re-enqueued DocumentVersion ${version.id}`);
    }
  }

  return requeued;
}

export function startReconciler(intervalMs = 20_000): () => void {
  // Run once shortly after startup to recover immediately after Redis FLUSHALL / restart
  const initialTimer = setTimeout(() => {
    void reconcilePendingExtractions().catch((err) => {
      console.error("[reconciler] Initial sweep error:", err);
    });
  }, 2000);

  const interval = setInterval(() => {
    void reconcilePendingExtractions().catch((err) => {
      console.error("[reconciler] Sweep error:", err);
    });
  }, intervalMs);

  return () => {
    clearTimeout(initialTimer);
    clearInterval(interval);
  };
}
