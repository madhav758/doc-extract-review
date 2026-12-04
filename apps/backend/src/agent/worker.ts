import { Worker, type Job } from "bullmq";
import {
  EXTRACTION_QUEUE_NAME,
  createRedisConnection,
  type ExtractionJobData,
} from "../queue.ts";
import { extractDocumentVersion } from "./extract.ts";
import { startReconciler } from "./reconciler.ts";

export function startExtractionWorker() {
  const worker = new Worker<ExtractionJobData>(
    EXTRACTION_QUEUE_NAME,
    async (job: Job<ExtractionJobData>) => {
      const { versionId } = job.data;
      console.log(
        `[agent-worker] Processing job ${job.id} (versionId=${versionId}, attempt=${job.attemptsMade + 1})`
      );

      const result = await extractDocumentVersion(versionId);
      console.log(`[agent-worker] Finished versionId=${versionId}`, result);
      return result;
    },
    {
      connection: createRedisConnection(),
      concurrency: 3,
    }
  );

  worker.on("failed", (job, err) => {
    console.error(
      `[agent-worker] Job ${job?.id} (versionId=${job?.data.versionId}) failed:`,
      err.message
    );
  });

  worker.on("error", (err) => {
    console.error("[agent-worker] Worker error:", err);
  });

  const stopReconciler = startReconciler();

  const shutdown = async () => {
    console.log("[agent-worker] Shutting down...");
    stopReconciler();
    await worker.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log(
    `[agent-worker] Listening on Redis queue "${EXTRACTION_QUEUE_NAME}"`
  );

  return worker;
}
