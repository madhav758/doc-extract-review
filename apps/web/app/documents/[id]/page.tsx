"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  getDocument,
  retryDocument,
  reviewValue,
  uploadDocumentVersion,
  type DocumentDetail,
  type DocumentType,
  type ExtractedValueItem,
  type VersionStatus,
} from "../../../lib/api";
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

type FilterTab = "all" | "pending" | "gaps" | "carried_over" | "reviewed";

function formatFieldLabel(key: string): string {
  return key
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(
  fullText: string,
  quote: string | null
): ReactNode {
  if (!quote || quote.trim().length === 0) {
    return fullText;
  }

  const trimmed = quote.trim();
  const exactIdx = fullText.indexOf(trimmed);
  if (exactIdx !== -1) {
    return (
      <>
        {fullText.slice(0, exactIdx)}
        <mark className={styles.highlight}>
          {fullText.slice(exactIdx, exactIdx + trimmed.length)}
        </mark>
        {fullText.slice(exactIdx + trimmed.length)}
      </>
    );
  }

  // Fallback: whitespace-flexible match for PDF line wraps
  const pattern = trimmed
    .split(/\s+/)
    .map(escapeRegExp)
    .join("\\s+");
  const match = new RegExp(pattern).exec(fullText);
  if (!match) {
    return fullText;
  }

  const start = match.index;
  const end = start + match[0].length;
  return (
    <>
      {fullText.slice(0, start)}
      <mark className={styles.highlight}>{fullText.slice(start, end)}</mark>
      {fullText.slice(end)}
    </>
  );
}

function sortValuesForReviewer(
  values: ExtractedValueItem[]
): ExtractedValueItem[] {
  const rank = (v: ExtractedValueItem): number => {
    if (v.reviewState === "pending" && v.previousValue) return 0; // Changed on v2+
    if (v.reviewState === "pending" && v.value === null) return 1; // Pending gap
    if (v.reviewState === "pending") return 2; // Pending normal
    if (v.carriedOver) return 3; // Carried over
    return 4; // Freshly reviewed
  };

  return [...values].sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.fieldKey.localeCompare(b.fieldKey);
  });
}

interface ValueCardProps {
  item: ExtractedValueItem;
  isSelected: boolean;
  onSelectQuote: () => void;
  onReviewed: (updated: ExtractedValueItem) => void;
}

function ValueCard({
  item,
  isSelected,
  onSelectQuote,
  onReviewed,
}: ValueCardProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [correctedValue, setCorrectedValue] = useState(
    item.latestReview?.correctedValue ?? item.value ?? ""
  );
  const [note, setNote] = useState(item.latestReview?.note ?? "");
  const [isSaving, setIsSaving] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);

  const isGap = item.value === null;
  const isChangedFromPrevious =
    item.reviewState === "pending" && item.previousValue !== null;
  const effectiveCorrection =
    item.reviewState === "corrected" ? item.latestReview?.correctedValue : null;

  async function handleApprove() {
    setCardError(null);
    setIsSaving(true);
    try {
      const res = await reviewValue(item.id, { action: "approve" });
      onReviewed({ ...res.value, previousValue: item.previousValue });
      setIsEditing(false);
    } catch (err) {
      setCardError(err instanceof Error ? err.message : "Failed to approve");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleSaveCorrection() {
    if (correctedValue.trim().length === 0) {
      setCardError("Please enter a corrected value.");
      return;
    }

    setCardError(null);
    setIsSaving(true);
    try {
      const res = await reviewValue(item.id, {
        action: "correct",
        correctedValue: correctedValue.trim(),
        note: note.trim() || undefined,
      });
      onReviewed({ ...res.value, previousValue: item.previousValue });
      setIsEditing(false);
    } catch (err) {
      setCardError(err instanceof Error ? err.message : "Failed to save correction");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <article
      className={`${styles.valueCard} ${
        item.reviewState === "pending" ? styles.valueCardPending : ""
      } ${isSelected ? styles.valueCardSelected : ""}`}
      onClick={onSelectQuote}
    >
      <div className={styles.valueCardHeader}>
        <div className={styles.fieldTitleGroup}>
          <h3 className={styles.fieldLabel}>{formatFieldLabel(item.fieldKey)}</h3>
          <span className={styles.fieldKeyMono}>{item.fieldKey}</span>
        </div>

        <div className={styles.badges}>
          {isChangedFromPrevious && (
            <span className={`${styles.badge} ${styles.badgeChanged}`}>
              Changed from v{item.previousValue?.versionNumber}
            </span>
          )}
          {isGap && (
            <span className={`${styles.badge} ${styles.badgeGap}`}>Gap</span>
          )}
          {item.carriedOver ? (
            <span className={`${styles.badge} ${styles.badgeCarried}`}>
              Carried Over ({item.reviewState})
            </span>
          ) : item.reviewState === "pending" ? (
            <span className={`${styles.badge} ${styles.badgePending}`}>
              Pending Review
            </span>
          ) : item.reviewState === "approved" ? (
            <span className={`${styles.badge} ${styles.badgeApproved}`}>
              Approved
            </span>
          ) : (
            <span className={`${styles.badge} ${styles.badgeCorrected}`}>
              Corrected
            </span>
          )}
        </div>
      </div>

      {/* Side-by-side: Extracted Value vs Source Quote */}
      <div className={styles.sideBySide}>
        <div className={styles.valueBox}>
          <span className={styles.boxLabel}>Extracted Value</span>
          {isGap ? (
            <div className={styles.gapBox}>
              <div className={styles.gapValue}>No value extracted (null)</div>
              <div className={styles.gapReason}>
                {item.gapReason ?? "Field not found in document."}
              </div>
            </div>
          ) : (
            <div className={styles.extractedValueText}>{item.value}</div>
          )}

          {effectiveCorrection && (
            <div className={styles.correctionDisplay}>
              <span className={styles.correctionLabel}>Reviewer Correction:</span>
              <span className={styles.correctionValue}>
                {effectiveCorrection}
              </span>
            </div>
          )}

          {item.latestReview?.note && (
            <div className={styles.reviewNote}>
              Note: {item.latestReview.note}
            </div>
          )}
        </div>

        <div className={styles.quoteBox}>
          <div className={styles.quoteHeader}>
            <span className={styles.boxLabel}>Source Quote</span>
            {item.evidence && (
              <span className={styles.highlightHint}>
                {isSelected ? "Highlighted →" : "Click to highlight"}
              </span>
            )}
          </div>
          {item.evidence ? (
            <blockquote className={styles.quoteText}>
              “{item.evidence}”
            </blockquote>
          ) : (
            <p className={styles.noQuote}>No verbatim source passage found.</p>
          )}
        </div>
      </div>

      {/* Previous version diff when evidence changed on v2+ */}
      {isChangedFromPrevious && item.previousValue && (
        <div className={styles.diffBox}>
          <div className={styles.diffTitle}>
            Previous Version (v{item.previousValue.versionNumber})
          </div>
          <div className={styles.diffGrid}>
            <div>
              <span className={styles.diffLabel}>Previous Value: </span>
              <span className={styles.diffVal}>
                {item.previousValue.value ?? "(gap)"}
              </span>
            </div>
            <div>
              <span className={styles.diffLabel}>Previous Review: </span>
              <span className={styles.diffVal}>
                {item.previousValue.reviewState}
                {item.previousValue.latestReview?.correctedValue
                  ? ` → ${item.previousValue.latestReview.correctedValue}`
                  : ""}
                {item.previousValue.latestReview?.note
                  ? ` (“${item.previousValue.latestReview.note}”)`
                  : ""}
              </span>
            </div>
            {item.previousValue.evidence && (
              <div className={styles.diffEvidence}>
                <span className={styles.diffLabel}>Previous Quote: </span>“
                {item.previousValue.evidence}”
              </div>
            )}
          </div>
        </div>
      )}

      {cardError && (
        <div className={styles.cardError} role="alert">
          {cardError}
        </div>
      )}

      {/* Inline Approve / Correct Controls */}
      {isEditing ? (
        <div
          className={styles.editForm}
          onClick={(e) => e.stopPropagation()}
        >
          <div className={styles.editRow}>
            <label className={styles.editField}>
              <span className={styles.boxLabel}>Corrected Value</span>
              <input
                type="text"
                className={styles.editInput}
                value={correctedValue}
                onChange={(e) => setCorrectedValue(e.target.value)}
                placeholder="Enter corrected value"
                disabled={isSaving}
              />
            </label>
            <label className={styles.editField}>
              <span className={styles.boxLabel}>Note (optional)</span>
              <input
                type="text"
                className={styles.editInput}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Reason for correction"
                disabled={isSaving}
              />
            </label>
          </div>
          <div className={styles.editActions}>
            <button
              type="button"
              className={styles.saveButton}
              onClick={() => void handleSaveCorrection()}
              disabled={isSaving}
            >
              {isSaving ? "Saving…" : "Save Correction"}
            </button>
            <button
              type="button"
              className={styles.cancelButton}
              onClick={() => {
                setIsEditing(false);
                setCardError(null);
              }}
              disabled={isSaving}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div
          className={styles.cardActions}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className={styles.approveButton}
            onClick={() => void handleApprove()}
            disabled={isSaving || (item.reviewState === "approved" && !item.carriedOver)}
          >
            {item.reviewState === "approved" && !item.carriedOver
              ? "Approved ✓"
              : "Approve"}
          </button>
          <button
            type="button"
            className={styles.correctButton}
            onClick={() => {
              setCorrectedValue(
                item.latestReview?.correctedValue ?? item.value ?? ""
              );
              setNote(item.latestReview?.note ?? "");
              setIsEditing(true);
            }}
            disabled={isSaving}
          >
            {item.reviewState === "corrected" ? "Edit Correction" : "Correct"}
          </button>
        </div>
      )}
    </article>
  );
}

export default function DocumentDetailPage() {
  const params = useParams<{ id: string }>();
  const docId = params.id;

  const versionInputRef = useRef<HTMLInputElement | null>(null);
  const [doc, setDoc] = useState<DocumentDetail | null>(null);
  const [selectedVersionNum, setSelectedVersionNum] = useState<number | undefined>(
    undefined
  );
  const [activeFilter, setActiveFilter] = useState<FilterTab>("all");
  const [selectedValueId, setSelectedValueId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isUploadingVersion, setIsUploadingVersion] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [banner, setBanner] = useState<{ type: "error" | "info"; text: string } | null>(
    null
  );

  const loadDocument = useCallback(
    async (versionOverride?: number) => {
      if (!docId) return;
      try {
        const fetched = await getDocument(docId, versionOverride);
        setDoc(fetched);
      } catch (err) {
        setBanner({
          type: "error",
          text: err instanceof Error ? err.message : "Failed to load document",
        });
      } finally {
        setIsLoading(false);
      }
    },
    [docId]
  );

  useEffect(() => {
    setIsLoading(true);
    void loadDocument(selectedVersionNum);
  }, [loadDocument, selectedVersionNum]);

  // Poll every 2s while selected version is queued or extracting
  useEffect(() => {
    const status = doc?.currentVersion.status;
    if (status !== "queued" && status !== "extracting") return;

    const timer = setInterval(() => {
      void loadDocument(selectedVersionNum);
    }, 2000);

    return () => clearInterval(timer);
  }, [doc?.currentVersion.status, loadDocument, selectedVersionNum]);

  async function handleVersionUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file || !docId) return;

    setBanner(null);
    setIsUploadingVersion(true);
    try {
      const res = await uploadDocumentVersion(docId, file);
      const note = res.inFlightPreviousVersion
        ? ` (v${res.inFlightPreviousVersion} was still in progress)`
        : "";
      setBanner({
        type: "info",
        text: `Uploaded v${res.version.versionNumber}${note} — extraction queued.`,
      });
      setSelectedVersionNum(res.version.versionNumber);
      await loadDocument(res.version.versionNumber);
    } catch (err) {
      setBanner({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to upload version",
      });
    } finally {
      setIsUploadingVersion(false);
      if (versionInputRef.current) {
        versionInputRef.current.value = "";
      }
    }
  }

  async function handleRetry() {
    if (!docId) return;
    setBanner(null);
    setIsRetrying(true);
    try {
      await retryDocument(docId);
      setBanner({ type: "info", text: "Extraction re-queued." });
      await loadDocument(selectedVersionNum);
    } catch (err) {
      setBanner({
        type: "error",
        text: err instanceof Error ? err.message : "Retry failed",
      });
    } finally {
      setIsRetrying(false);
    }
  }

  function handleValueReviewed(updated: ExtractedValueItem) {
    setDoc((prev) => {
      if (!prev) return prev;
      const nextValues = prev.currentVersion.values.map((v) =>
        v.id === updated.id ? updated : v
      );

      let pending = 0;
      let approved = 0;
      let corrected = 0;
      let carriedOver = 0;
      let gaps = 0;
      for (const v of nextValues) {
        if (v.value === null) gaps += 1;
        if (v.reviewState === "pending") pending += 1;
        else if (v.carriedOver) carriedOver += 1;
        else if (v.reviewState === "approved") approved += 1;
        else if (v.reviewState === "corrected") corrected += 1;
      }

      return {
        ...prev,
        currentVersion: {
          ...prev.currentVersion,
          values: nextValues,
          progress: {
            total: nextValues.length,
            pending,
            approved,
            corrected,
            carriedOver,
            gaps,
          },
        },
      };
    });
  }

  const sortedValues = useMemo(
    () => sortValuesForReviewer(doc?.currentVersion.values ?? []),
    [doc?.currentVersion.values]
  );

  const filteredValues = useMemo(() => {
    return sortedValues.filter((v) => {
      if (activeFilter === "pending") return v.reviewState === "pending";
      if (activeFilter === "gaps") return v.value === null;
      if (activeFilter === "carried_over") return v.carriedOver;
      if (activeFilter === "reviewed")
        return v.reviewState !== "pending" && !v.carriedOver;
      return true;
    });
  }, [sortedValues, activeFilter]);

  const activeQuote = useMemo(() => {
    const selected = sortedValues.find((v) => v.id === selectedValueId);
    return selected?.evidence ?? null;
  }, [sortedValues, selectedValueId]);

  if (isLoading && !doc) {
    return (
      <div className={styles.page}>
        <div className={styles.loadingState}>Loading document…</div>
      </div>
    );
  }

  if (!doc) {
    return (
      <div className={styles.page}>
        <Link href="/" className={styles.backLink}>
          ← All Documents
        </Link>
        <div className={styles.errorBanner}>
          {banner?.text ?? "Document not found."}
        </div>
      </div>
    );
  }

  const { currentVersion } = doc;
  const { progress } = currentVersion;

  return (
    <div className={styles.page}>
      <div className={styles.topNav}>
        <Link href="/" className={styles.backLink}>
          ← All Documents
        </Link>
      </div>

      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.titleRow}>
            <h1 className={styles.title}>{doc.title}</h1>
            <span className={styles.typeBadge}>{TYPE_LABELS[doc.type]}</span>
            <span
              className={`${styles.statusPill} ${STATUS_CLASS[currentVersion.status]}`}
            >
              {currentVersion.status}
            </span>
          </div>

          <div className={styles.versionBar}>
            <span className={styles.versionLabel}>Versions:</span>
            {doc.versions.map((v) => {
              const active = v.versionNumber === currentVersion.versionNumber;
              return (
                <button
                  key={v.id}
                  type="button"
                  className={`${styles.versionChip} ${
                    active ? styles.versionChipActive : ""
                  }`}
                  onClick={() => {
                    setSelectedVersionNum(v.versionNumber);
                    setSelectedValueId(null);
                  }}
                >
                  v{v.versionNumber}
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.headerActions}>
          <input
            ref={versionInputRef}
            type="file"
            accept="application/pdf,.pdf"
            className={styles.hiddenInput}
            onChange={(e) => void handleVersionUpload(e)}
          />
          <button
            type="button"
            className={styles.uploadVersionButton}
            onClick={() => versionInputRef.current?.click()}
            disabled={isUploadingVersion}
          >
            {isUploadingVersion ? "Uploading…" : "+ Upload New Version"}
          </button>
          {currentVersion.status === "failed" && (
            <button
              type="button"
              className={styles.retryButton}
              onClick={() => void handleRetry()}
              disabled={isRetrying}
            >
              {isRetrying ? "Retrying…" : "Retry Extraction"}
            </button>
          )}
        </div>
      </header>

      {banner && (
        <div
          className={
            banner.type === "error" ? styles.errorBanner : styles.infoBanner
          }
          role="status"
        >
          {banner.text}
        </div>
      )}

      {currentVersion.status === "failed" && (
        <div className={styles.errorBanner} role="alert">
          <strong>Extraction Failed:</strong>{" "}
          {currentVersion.error ?? "Unknown error. Click Retry Extraction above."}
        </div>
      )}

      {(currentVersion.status === "queued" ||
        currentVersion.status === "extracting") && (
        <div className={styles.inProgressBox}>
          <div className={styles.spinner} />
          <div>
            <div className={styles.inProgressTitle}>
              {currentVersion.status === "queued"
                ? `Version ${currentVersion.versionNumber} is queued for extraction…`
                : `Extracting fields from Version ${currentVersion.versionNumber} with LLM…`}
            </div>
            <div className={styles.inProgressHint}>
              This page automatically updates every 2 seconds. Make sure the
              worker (`bun run worker`) is running.
            </div>
          </div>
        </div>
      )}

      {currentVersion.status === "extracted" && (
        <>
          {/* 5-second glance summary & filter strip */}
          <section className={styles.statsStrip}>
            <button
              type="button"
              className={`${styles.statCard} ${
                activeFilter === "all" ? styles.statCardActive : ""
              }`}
              onClick={() => setActiveFilter("all")}
            >
              <span className={styles.statNumber}>{progress.total}</span>
              <span className={styles.statLabel}>All Fields</span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statPending} ${
                activeFilter === "pending" ? styles.statCardActive : ""
              }`}
              onClick={() => setActiveFilter("pending")}
            >
              <span className={styles.statNumber}>{progress.pending}</span>
              <span className={styles.statLabel}>Needs Review</span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statCarried} ${
                activeFilter === "carried_over" ? styles.statCardActive : ""
              }`}
              onClick={() => setActiveFilter("carried_over")}
            >
              <span className={styles.statNumber}>{progress.carriedOver}</span>
              <span className={styles.statLabel}>Carried Over</span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statReviewed} ${
                activeFilter === "reviewed" ? styles.statCardActive : ""
              }`}
              onClick={() => setActiveFilter("reviewed")}
            >
              <span className={styles.statNumber}>
                {progress.approved + progress.corrected}
              </span>
              <span className={styles.statLabel}>
                Reviewed ({progress.approved} app / {progress.corrected} corr)
              </span>
            </button>
            <button
              type="button"
              className={`${styles.statCard} ${styles.statGap} ${
                activeFilter === "gaps" ? styles.statCardActive : ""
              }`}
              onClick={() => setActiveFilter("gaps")}
            >
              <span className={styles.statNumber}>{progress.gaps}</span>
              <span className={styles.statLabel}>Gaps</span>
            </button>
          </section>

          <div className={styles.workspaceGrid}>
            {/* Left: Value Review Cards */}
            <section className={styles.valuesColumn}>
              {filteredValues.length === 0 ? (
                <div className={styles.emptyFilter}>
                  No fields match this filter.
                </div>
              ) : (
                filteredValues.map((item) => (
                  <ValueCard
                    key={item.id}
                    item={item}
                    isSelected={selectedValueId === item.id}
                    onSelectQuote={() => setSelectedValueId(item.id)}
                    onReviewed={handleValueReviewed}
                  />
                ))
              )}
            </section>

            {/* Right: Version Parsed Text with Highlighted Quote */}
            <aside className={styles.docTextColumn}>
              <div className={styles.docTextCard}>
                <div className={styles.docTextHeader}>
                  <h2 className={styles.docTextTitle}>
                    Version {currentVersion.versionNumber} Document Text
                  </h2>
                  {activeQuote && (
                    <button
                      type="button"
                      className={styles.clearHighlightBtn}
                      onClick={() => setSelectedValueId(null)}
                    >
                      Clear highlight
                    </button>
                  )}
                </div>
                <pre className={styles.docTextBody}>
                  {currentVersion.parsedText
                    ? renderHighlightedText(currentVersion.parsedText, activeQuote)
                    : "No parsed text available for this version."}
                </pre>
              </div>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
