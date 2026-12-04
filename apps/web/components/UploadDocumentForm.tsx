"use client";

import { useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from "react";
import { uploadDocument, type DocumentItem, type DocumentType } from "../lib/api";
import styles from "./UploadDocumentForm.module.css";

const DOCUMENT_TYPES: { value: DocumentType; label: string }[] = [
  { value: "invoice", label: "Invoice" },
  { value: "lease", label: "Lease" },
  { value: "market_report", label: "Market Report" },
];

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface UploadDocumentFormProps {
  onUploaded: (document: DocumentItem) => void;
}

export function UploadDocumentForm({ onUploaded }: UploadDocumentFormProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [type, setType] = useState<DocumentType>("invoice");
  const [title, setTitle] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  function selectFile(candidate: File | null) {
    setError(null);
    setSuccess(null);

    if (!candidate) {
      setFile(null);
      return;
    }

    const isPdf =
      candidate.type === "application/pdf" ||
      candidate.name.toLowerCase().endsWith(".pdf");

    if (!isPdf) {
      setError("Please select a valid PDF (.pdf) file.");
      return;
    }

    setFile(candidate);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0] ?? null;
    selectFile(selected);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
    const dropped = event.dataTransfer.files?.[0] ?? null;
    selectFile(dropped);
  }

  function clearFile() {
    setFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSuccess(null);

    if (!file) {
      setError("Please choose a PDF file to upload.");
      return;
    }

    setIsUploading(true);
    try {
      const created = await uploadDocument({ file, type, title });
      onUploaded(created);
      setSuccess(`Uploaded "${created.title}" (v${created.currentVersion?.versionNumber ?? 1})`);
      clearFile();
      setTitle("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setIsUploading(false);
    }
  }

  return (
    <form className={styles.card} onSubmit={handleSubmit}>
      <div className={styles.header}>
        <h2 className={styles.heading}>Upload PDF Document</h2>
        <p className={styles.subheading}>
          Select a document type and attach a PDF to send it to the backend.
        </p>
      </div>

      <div
        className={`${styles.dropzone} ${isDragging ? styles.dropzoneActive : ""} ${
          file ? styles.dropzoneFilled : ""
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="application/pdf,.pdf"
          onChange={handleFileChange}
          className={styles.hiddenInput}
          aria-label="Upload PDF document"
        />

        {file ? (
          <div className={styles.fileSelected}>
            <div>
              <p className={styles.fileName}>{file.name}</p>
              <p className={styles.fileMeta}>{formatFileSize(file.size)} · PDF</p>
            </div>
            <button
              type="button"
              className={styles.clearButton}
              onClick={(e) => {
                e.stopPropagation();
                clearFile();
              }}
            >
              Remove
            </button>
          </div>
        ) : (
          <div className={styles.dropPrompt}>
            <span className={styles.dropTitle}>
              Drop a PDF here, or <span className={styles.browseLink}>browse</span>
            </span>
            <span className={styles.dropHint}>PDF files only · up to 20 MB</span>
          </div>
        )}
      </div>

      <div className={styles.fieldsRow}>
        <label className={styles.field}>
          <span className={styles.label}>Document Type</span>
          <select
            className={styles.select}
            value={type}
            onChange={(e) => setType(e.target.value as DocumentType)}
            disabled={isUploading}
          >
            {DOCUMENT_TYPES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className={styles.field}>
          <span className={styles.label}>Title (optional)</span>
          <input
            type="text"
            className={styles.input}
            placeholder="Defaults to filename"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            disabled={isUploading}
          />
        </label>
      </div>

      {error && (
        <p className={styles.errorBanner} role="alert">
          {error}
        </p>
      )}
      {success && (
        <p className={styles.successBanner} role="status">
          {success}
        </p>
      )}

      <div className={styles.actions}>
        <button
          type="submit"
          className={styles.submitButton}
          disabled={!file || isUploading}
        >
          {isUploading ? "Uploading..." : "Upload Document"}
        </button>
      </div>
    </form>
  );
}
