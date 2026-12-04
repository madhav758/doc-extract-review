import type { ReviewState } from "db";

export interface ProgressCounts {
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
  gaps: number;
}

export function computeProgress(
  values: Array<{
    value: string | null;
    reviewState: ReviewState;
    carriedOver: boolean;
  }>
): ProgressCounts {
  let pending = 0;
  let approved = 0;
  let corrected = 0;
  let carriedOver = 0;
  let gaps = 0;

  for (const item of values) {
    if (item.value === null) {
      gaps += 1;
    }

    if (item.reviewState === "pending") {
      pending += 1;
    } else if (item.carriedOver) {
      carriedOver += 1;
    } else if (item.reviewState === "approved") {
      approved += 1;
    } else if (item.reviewState === "corrected") {
      corrected += 1;
    }
  }

  return {
    total: values.length,
    pending,
    approved,
    corrected,
    carriedOver,
    gaps,
  };
}
