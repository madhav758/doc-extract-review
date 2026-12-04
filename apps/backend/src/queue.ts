import { Queue } from "bullmq";
import Redis from "ioredis";

export const EXTRACTION_QUEUE_NAME = "document-extraction";

export interface ExtractionJobData {
  versionId: string;
}

export function createRedisConnection(): Redis {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6380";
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
  });
}

export const extractionQueue = new Queue<ExtractionJobData>(
  EXTRACTION_QUEUE_NAME,
  {
    connection: createRedisConnection(),
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 3000,
      },
      removeOnComplete: 100,
      removeOnFail: 200,
    },
  }
);

/**
 * Enqueues an extraction job for a DocumentVersion.
 * Uses versionId as the BullMQ jobId to prevent duplicate jobs.
 * Never throws if Redis is temporarily unavailable — Postgres remains
 * the system of record with status = "queued" for the reconciler to pick up.
 */
export async function enqueueExtraction(versionId: string): Promise<boolean> {
  try {
    await extractionQueue.add(
      "extract",
      { versionId },
      { jobId: versionId }
    );
    return true;
  } catch (err) {
    console.error(`Failed to enqueue extraction for version ${versionId}:`, err);
    return false;
  }
}
