export type DocumentType = "invoice" | "lease" | "market_report";
export type VersionStatus = "queued" | "extracting" | "extracted" | "failed";
export type ReviewState = "pending" | "approved" | "corrected";
export type ReviewAction = "approve" | "correct";

export interface ProgressCounts {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
}

export interface ReviewItem {
  id: string;
  valueId: string;
  action: ReviewAction;
  correctedValue: string | null;
  note: string | null;
  carriedFromReviewId: string | null;
  createdAt: string;
}

export interface PreviousValueInfo {
  id: string;
  versionNumber: number;
  value: string | null;
  evidence: string | null;
  gapReason: string | null;
  reviewState: ReviewState;
  carriedOver: boolean;
  latestReview: ReviewItem | null;
}

export interface ExtractedValueItem {
  id: string;
  versionId: string;
  fieldKey: string;
  value: string | null;
  evidence: string | null;
  gapReason: string | null;
  reviewState: ReviewState;
  carriedOver: boolean;
  previousValueId: string | null;
  reviews: ReviewItem[];
  latestReview: ReviewItem | null;
  previousValue: PreviousValueInfo | null;
}

export interface DocumentVersionSummary {
  id: string;
  versionNumber: number;
  status: VersionStatus;
  filePath: string;
  error: string | null;
  createdAt: string;
  progress: ProgressCounts;
}

export interface DocumentItem {
  id: string;
  title: string;
  type: DocumentType;
  createdAt: string;
  versionCount: number;
  currentVersion: DocumentVersionSummary | null;
}

export interface DocumentDetail {
  id: string;
  title: string;
  type: DocumentType;
  createdAt: string;
  versions: Array<{
    id: string;
    versionNumber: number;
    status: VersionStatus;
    createdAt: string;
  }>;
  currentVersion: {
    id: string;
    versionNumber: number;
    status: VersionStatus;
    filePath: string;
    parsedText: string | null;
    error: string | null;
    createdAt: string;
    progress: ProgressCounts;
    values: ExtractedValueItem[];
  };
}

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export async function getDocuments(): Promise<DocumentItem[]> {
  const res = await fetch(`${API_URL}/documents`, {
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to load documents (${res.status})`);
  }

  const data = (await res.json()) as { documents: DocumentItem[] };
  return data.documents;
}

export async function getDocument(
  id: string,
  version?: number
): Promise<DocumentDetail> {
  const query = version ? `?version=${version}` : "";
  const res = await fetch(`${API_URL}/documents/${encodeURIComponent(id)}${query}`, {
    cache: "no-store",
  });

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `Failed to load document (${res.status})`);
  }

  const data = (await res.json()) as { document: DocumentDetail };
  return data.document;
}

export async function uploadDocument(params: {
  file: File;
  type: DocumentType;
  title?: string;
}): Promise<DocumentItem> {
  const formData = new FormData();
  formData.append("file", params.file);
  formData.append("type", params.type);
  if (params.title && params.title.trim().length > 0) {
    formData.append("title", params.title.trim());
  }

  const res = await fetch(`${API_URL}/documents`, {
    method: "POST",
    body: formData,
  });

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error ?? `Upload failed (${res.status})`);
  }

  return (body as { document: DocumentItem }).document;
}

export async function uploadDocumentVersion(
  documentId: string,
  file: File
): Promise<{
  documentId: string;
  version: DocumentVersionSummary;
  inFlightPreviousVersion: number | null;
}> {
  const formData = new FormData();
  formData.append("file", file);

  const res = await fetch(
    `${API_URL}/documents/${encodeURIComponent(documentId)}/versions`,
    {
      method: "POST",
      body: formData,
    }
  );

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error ?? `Version upload failed (${res.status})`);
  }

  return body as {
    documentId: string;
    version: DocumentVersionSummary;
    inFlightPreviousVersion: number | null;
  };
}

export async function reviewValue(
  valueId: string,
  payload:
    | { action: "approve"; note?: string }
    | { action: "correct"; correctedValue: string; note?: string }
): Promise<{
  value: ExtractedValueItem;
  review: ReviewItem;
  progress: ProgressCounts;
}> {
  const res = await fetch(
    `${API_URL}/values/${encodeURIComponent(valueId)}/review`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error ?? `Review failed (${res.status})`);
  }

  return body as {
    value: ExtractedValueItem;
    review: ReviewItem;
    progress: ProgressCounts;
  };
}

export async function retryDocument(documentId: string): Promise<void> {
  const res = await fetch(
    `${API_URL}/documents/${encodeURIComponent(documentId)}/retry`,
    { method: "POST" }
  );

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error ?? `Retry failed (${res.status})`);
  }
}
