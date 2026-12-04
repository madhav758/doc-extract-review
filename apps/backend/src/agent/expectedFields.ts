import fs from "node:fs";
import path from "node:path";
import type { DocumentType } from "db";

export interface ExpectedFieldSpec {
  key: string;
  label?: string;
  description?: string;
}

const FIXTURES_EXPECTED_FIELDS_PATH = path.resolve(
  import.meta.dir,
  "../../../../fixtures/expected-fields.json"
);

// Fallback specs used only until fixtures/expected-fields.json is placed in the repo root.
const FALLBACK_FIELDS: Record<DocumentType, ExpectedFieldSpec[]> = {
  invoice: [
    { key: "invoice_number", label: "Invoice Number" },
    { key: "vendor_name", label: "Vendor Name" },
    { key: "invoice_date", label: "Invoice Date" },
    { key: "due_date", label: "Due Date" },
    { key: "subtotal", label: "Subtotal" },
    { key: "tax", label: "Tax" },
    { key: "total_amount", label: "Total Amount" },
  ],
  lease: [
    { key: "landlord_name", label: "Landlord Name" },
    { key: "tenant_name", label: "Tenant Name" },
    { key: "property_address", label: "Property Address" },
    { key: "lease_start_date", label: "Lease Start Date" },
    { key: "lease_end_date", label: "Lease End Date" },
    { key: "monthly_rent", label: "Monthly Rent" },
    { key: "security_deposit", label: "Security Deposit" },
  ],
  market_report: [
    { key: "report_title", label: "Report Title" },
    { key: "report_date", label: "Report Date" },
    { key: "market_region", label: "Market Region" },
    { key: "vacancy_rate", label: "Vacancy Rate" },
    { key: "average_rent", label: "Average Rent" },
  ],
};

function normalizeFieldList(raw: unknown): ExpectedFieldSpec[] {
  if (!Array.isArray(raw)) return [];

  return raw
    .map((item): ExpectedFieldSpec | null => {
      if (typeof item === "string") {
        return { key: item };
      }
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const key =
          typeof obj.key === "string"
            ? obj.key
            : typeof obj.field === "string"
              ? obj.field
              : typeof obj.name === "string"
                ? obj.name
                : null;
        if (!key) return null;
        return {
          key,
          label: typeof obj.label === "string" ? obj.label : undefined,
          description:
            typeof obj.description === "string" ? obj.description : undefined,
        };
      }
      return null;
    })
    .filter((f): f is ExpectedFieldSpec => f !== null);
}

export function getExpectedFields(docType: DocumentType): ExpectedFieldSpec[] {
  if (fs.existsSync(FIXTURES_EXPECTED_FIELDS_PATH)) {
    const rawJson = JSON.parse(
      fs.readFileSync(FIXTURES_EXPECTED_FIELDS_PATH, "utf-8")
    ) as Record<string, unknown>;

    const entry = rawJson[docType];
    const parsed = normalizeFieldList(entry);
    if (parsed.length > 0) {
      return parsed;
    }

    if (entry && typeof entry === "object" && "fields" in entry) {
      const nested = normalizeFieldList(
        (entry as Record<string, unknown>).fields
      );
      if (nested.length > 0) {
        return nested;
      }
    }
  } else {
    console.warn(
      `[expectedFields] fixtures/expected-fields.json not found at ${FIXTURES_EXPECTED_FIELDS_PATH}; using fallback fields for '${docType}'.`
    );
  }

  return FALLBACK_FIELDS[docType];
}
