"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  getDocuments,
  retryDocument,
  type DocumentItem,
  type DocumentType,
  type ProgressCounts,
  type VersionStatus,
} from "../lib/api";
import { UploadDocumentForm } from "../components/UploadDocumentForm";
import styles from "./page.module.css";

const TYPE_LABELS: Record<DocumentType, string> = {
  invoice: "Invoice",
  lease: "Lease",
  market_report: "Market Report",
};

const STATUS_CLASS: Record<VersionStatus, string> = {
  queued: styles.statusQueued ?? "",
  extracting: styles.statusExtracting ?? "",
  extracted: styles.statusExtracted ?? "",
  failed: styles.statusFailed ?? "",
};

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function ProgressSummary({
  status,
  progress,
}: {
  status: VersionStatus;
  progress: ProgressCounts | undefined;
}) {
  if (status !== "extracted" || !progress || progress.total === 0) {
    return <span className={styles.muted}>—</span>;
  }

  const reviewed = progress.approved + progress.corrected + progress.carriedOver;
  const pct = Math.round((reviewed / progress.total) * 100);

  return (
    <div className={styles.progressCell}>
      <div className={styles.progressBarTrack}>
        <div
          className={styles.progressBarFill}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className={styles.progressMeta}>
        {progress.pending > 0 ? (
          <span className={styles.pendingHighlight}>
            {progress.pending} pending
          </span>
        ) : (
          <span className={styles.allDoneHighlight}>All reviewed</span>
        )}
        <span>
          · {progress.approved} app / {progress.corrected} corr /{" "}
          {progress.carriedOver} carried
        </span>
        {progress.gaps > 0 && (
          <span className={styles.gapCount}>· {progress.gaps} gap</span>
        )}
      </div>
    </div>
  );
}

export default function HomePage() {
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDocuments = useCallback(async () => {
    try {
      setError(null);
      const list = await getDocuments();
      setDocuments(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load documents");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  // Conditional polling: only poll while at least one document is queued or extracting
  useEffect(() => {
    const hasInFlight = documents.some((doc) => {
      const status = doc.currentVersion?.status;
      return status === "queued" || status === "extracting";
    });
    if (!hasInFlight) return;

    const timer = setInterval(() => {
      void loadDocuments();
    }, 2000);

    return () => clearInterval(timer);
  }, [documents, loadDocuments]);

  function handleUploaded(created: DocumentItem) {
    setDocuments((prev) => [created, ...prev.filter((d) => d.id !== created.id)]);
  }

  async function handleRetry(docId: string) {
    setRetryingId(docId);
    try {
      await retryDocument(docId);
      await loadDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Retry failed");
    } finally {
      setRetryingId(null);
    }
  }

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Document Extraction & Review</h1>
          <p className={styles.subtitle}>
            Upload client PDFs, inspect LLM-extracted values beside verbatim source
            quotes, and carry over reviews across versions.
          </p>
        </div>
      </header>

      <main className={styles.main}>
        <UploadDocumentForm onUploaded={handleUploaded} />

        <section className={styles.listSection}>
          <div className={styles.listHeader}>
            <h2 className={styles.sectionTitle}>
              Documents ({documents.length})
            </h2>
            <button
              type="button"
              className={styles.refreshButton}
              onClick={() => void loadDocuments()}
              disabled={isLoading}
            >
              Refresh
            </button>
          </div>

          {error && (
            <div className={styles.errorBox}>
              <span>{error}</span>
              <span className={styles.errorHint}>
                Make sure the backend is running on port 3001.
              </span>
            </div>
          )}

          {isLoading ? (
            <div className={styles.emptyState}>Loading documents…</div>
          ) : documents.length === 0 ? (
            <div className={styles.emptyState}>
              No documents uploaded yet. Upload a PDF above to get started.
            </div>
          ) : (
            <div className={styles.tableWrapper}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Type</th>
                    <th>Version</th>
                    <th>Status</th>
                    <th>Review Progress</th>
                    <th>Updated</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((doc) => {
                    const status = doc.currentVersion?.status ?? "queued";
                    const version = doc.currentVersion?.versionNumber ?? 1;

                    return (
                      <tr key={doc.id} className={styles.row}>
                        <td>
                          <Link
                            href={`/documents/${doc.id}`}
                            className={styles.docLink}
                          >
                            <div className={styles.docTitle}>{doc.title}</div>
                            <div className={styles.docId}>{doc.id}</div>
                          </Link>
                        </td>
                        <td>
                          <span className={styles.typeBadge}>
                            {TYPE_LABELS[doc.type]}
                          </span>
                        </td>
                        <td className={styles.mono}>v{version}</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${STATUS_CLASS[status]}`}
                          >
                            {status}
                          </span>
                        </td>
                        <td>
                          <ProgressSummary
                            status={status}
                            progress={doc.currentVersion?.progress}
                          />
                        </td>
                        <td className={styles.muted}>
                          {formatDate(
                            doc.currentVersion?.createdAt ?? doc.createdAt
                          )}
                        </td>
                        <td className={styles.actionsCell}>
                          {status === "failed" ? (
                            <button
                              type="button"
                              className={styles.retryButton}
                              onClick={() => void handleRetry(doc.id)}
                              disabled={retryingId === doc.id}
                            >
                              {retryingId === doc.id ? "Retrying…" : "Retry"}
                            </button>
                          ) : (
                            <Link
                              href={`/documents/${doc.id}`}
                              className={styles.reviewLink}
                            >
                              Review →
                            </Link>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
