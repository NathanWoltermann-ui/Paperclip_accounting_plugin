import type {
  BankStatementLine,
  DeletionEligibility,
  DeletionEligibilityOptions,
  DuplicateBankStatementLineCandidate,
  DuplicateDetectionOptions,
  DuplicateEvidence,
  DuplicateRiskLevel,
} from "./types.js";

const DEFAULT_NEAR_DATE_WINDOW_DAYS = 1;
const DEFAULT_TEXT_SIMILARITY = 0.72;

export function identifyDuplicateBankStatementLines(
  lines: BankStatementLine[],
  options: DuplicateDetectionOptions = {},
): DuplicateBankStatementLineCandidate[] {
  const eligibleLines = lines
    .filter((line) => line.id)
    .filter((line) => matchesOptions(line, options));

  const groups = new Map<string, { lines: BankStatementLine[]; riskLevel: DuplicateRiskLevel; matchedFields: string[] }>();

  addMapGroups(groups, eligibleLines, "exact", exactExternalTransactionKey, [
    "externalTransactionId",
    "amount",
    "currency",
    "bankAccountId",
  ]);
  addMapGroups(groups, eligibleLines, "exact", exactStatementLineKey, [
    "date",
    "amount",
    "currency",
    "bankAccountId",
    "journalId",
    "label",
    "reference",
    "partnerId",
  ]);
  addMapGroups(groups, eligibleLines, "probable", probableStatementLineKey, [
    "date",
    "amount",
    "currency",
    "bankAccountId",
    "journalId",
    "label",
    "reference",
  ]);

  for (const pair of nearDuplicatePairs(eligibleLines, options)) {
    const key = sortedGroupKey(pair.map((line) => line.id));
    if (!groups.has(key)) {
      groups.set(key, {
        lines: pair,
        riskLevel: "needs_review",
        matchedFields: ["nearDate", "amount", "currency", "bankAccountId", "labelSimilarity"],
      });
    }
  }

  return [...groups.values()]
    .map(toCandidate)
    .filter((candidate) => candidate.recommendedLineIdsToDelete.length > 0)
    .sort((a, b) => riskRank(a.riskLevel) - riskRank(b.riskLevel) || a.groupId.localeCompare(b.groupId));
}

export function evaluateBankStatementLineDeletionEligibility(
  line: BankStatementLine | null | undefined,
  options: DeletionEligibilityOptions = {},
): DeletionEligibility {
  const checkedAt = new Date().toISOString();
  if (!line) {
    return {
      lineId: "unknown",
      status: "ineligible",
      reasons: ["bank_statement_line_not_found"],
      checkedAt,
    };
  }

  const reasons: string[] = [];
  if (line.isReconciled) reasons.push("line_is_reconciled");
  if ((line.matchedMoveLineIds ?? []).length > 0) reasons.push("line_has_matched_move_lines");
  if (line.locked) reasons.push("line_is_locked");
  if (line.odooCanUnlink === false) reasons.push("odoo_unlink_not_allowed");
  if (!options.allowPostedUnreconciled && line.state && !["draft", "open"].includes(line.state)) {
    reasons.push(`state_${line.state}_is_not_delete_eligible`);
  }
  if (options.periodLockDate && compareIsoDates(line.date, options.periodLockDate) <= 0) {
    reasons.push("line_date_is_on_or_before_period_lock_date");
  }

  return {
    lineId: line.id,
    status: reasons.length === 0 ? "eligible" : "ineligible",
    reasons,
    checkedAt,
  };
}

function addMapGroups(
  groups: Map<string, { lines: BankStatementLine[]; riskLevel: DuplicateRiskLevel; matchedFields: string[] }>,
  lines: BankStatementLine[],
  riskLevel: DuplicateRiskLevel,
  keyFn: (line: BankStatementLine) => string | null,
  matchedFields: string[],
) {
  const bucket = new Map<string, BankStatementLine[]>();
  for (const line of lines) {
    const key = keyFn(line);
    if (!key) continue;
    const list = bucket.get(key) ?? [];
    list.push(line);
    bucket.set(key, list);
  }

  for (const list of bucket.values()) {
    const unique = uniqueLines(list);
    if (unique.length < 2) continue;
    const key = sortedGroupKey(unique.map((line) => line.id));
    const existing = groups.get(key);
    if (!existing || riskRank(riskLevel) < riskRank(existing.riskLevel)) {
      groups.set(key, { lines: unique, riskLevel, matchedFields });
    }
  }
}

function toCandidate(input: {
  lines: BankStatementLine[];
  riskLevel: DuplicateRiskLevel;
  matchedFields: string[];
}): DuplicateBankStatementLineCandidate {
  const sorted = [...input.lines].sort(compareKeepPriority);
  const keep = sorted[0];
  const deleteLines = sorted.slice(1);
  const eligibility = deleteLines.map((line) => evaluateBankStatementLineDeletionEligibility(line));
  const ineligibleReasons = eligibility.flatMap((item) => item.reasons);

  return {
    groupId: sortedGroupKey(sorted.map((line) => line.id)),
    candidateLineIds: sorted.map((line) => line.id),
    recommendedLineIdToKeep: keep.id,
    recommendedLineIdsToDelete: deleteLines.map((line) => line.id),
    riskLevel: input.riskLevel,
    evidence: buildEvidence(sorted, input.matchedFields),
    deletionEligibilityStatus: ineligibleReasons.length === 0 ? "eligible" : "ineligible",
    deletionEligibilityReasons: [...new Set(ineligibleReasons)],
  };
}

function buildEvidence(lines: BankStatementLine[], matchedFields: string[]): DuplicateEvidence {
  const dates = lines.map((line) => normalizeDate(line.date)).filter(Boolean).sort();
  return {
    amount: normalizeAmount(lines[0]?.amount),
    currency: normalizeCurrency(lines[0]?.currency),
    dateRange: { from: dates[0] ?? "", to: dates[dates.length - 1] ?? "" },
    bankAccountId: firstPresent(lines.map((line) => line.bankAccountId ?? line.accountId)),
    journalId: firstPresent(lines.map((line) => line.journalId)),
    labelFingerprint: firstPresent(lines.map((line) => textFingerprint(line.label))),
    referenceFingerprint: firstPresent(lines.map((line) => textFingerprint(line.reference))),
    partnerIds: uniquePresent(lines.map((line) => line.partnerId)),
    externalTransactionIds: uniquePresent(lines.map((line) => line.externalTransactionId)),
    importBatchIds: uniquePresent(lines.map((line) => line.importBatchId)),
    matchedFields,
  };
}

function nearDuplicatePairs(lines: BankStatementLine[], options: DuplicateDetectionOptions): BankStatementLine[][] {
  const windowDays = options.nearDateWindowDays ?? DEFAULT_NEAR_DATE_WINDOW_DAYS;
  const minimumSimilarity = options.minimumTextSimilarity ?? DEFAULT_TEXT_SIMILARITY;
  const pairs: BankStatementLine[][] = [];

  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const left = lines[i];
      const right = lines[j];
      if (accountKey(left) !== accountKey(right)) continue;
      if (normalizeAmount(left.amount) !== normalizeAmount(right.amount)) continue;
      if (normalizeCurrency(left.currency) !== normalizeCurrency(right.currency)) continue;
      if (Math.abs(daysBetween(left.date, right.date)) > windowDays) continue;

      const leftText = [left.label, left.reference, left.partnerId].map(textFingerprint).filter(Boolean).join(" ");
      const rightText = [right.label, right.reference, right.partnerId].map(textFingerprint).filter(Boolean).join(" ");
      if (!leftText || !rightText) continue;
      if (jaccardSimilarity(leftText, rightText) < minimumSimilarity) continue;

      pairs.push([left, right]);
    }
  }

  return pairs;
}

function exactExternalTransactionKey(line: BankStatementLine): string | null {
  const externalId = clean(line.externalTransactionId);
  if (!externalId) return null;
  return [
    "external",
    accountKey(line),
    normalizeAmount(line.amount),
    normalizeCurrency(line.currency),
    externalId,
  ].join("|");
}

function exactStatementLineKey(line: BankStatementLine): string | null {
  const label = textFingerprint(line.label);
  const reference = textFingerprint(line.reference);
  const partner = clean(line.partnerId);
  if (!label && !reference) return null;
  return [
    "exact",
    accountKey(line),
    normalizeDate(line.date),
    normalizeAmount(line.amount),
    normalizeCurrency(line.currency),
    label,
    reference,
    partner,
  ].join("|");
}

function probableStatementLineKey(line: BankStatementLine): string | null {
  const fingerprint = [textFingerprint(line.label), textFingerprint(line.reference)].filter(Boolean).join(" ");
  if (!fingerprint) return null;
  return [
    "probable",
    accountKey(line),
    normalizeDate(line.date),
    normalizeAmount(line.amount),
    normalizeCurrency(line.currency),
    fingerprint,
  ].join("|");
}

function matchesOptions(line: BankStatementLine, options: DuplicateDetectionOptions): boolean {
  if (options.clientId && line.clientId && line.clientId !== options.clientId) return false;
  if (options.bankAccountId && line.bankAccountId !== options.bankAccountId) return false;
  if (options.journalId && line.journalId !== options.journalId) return false;
  if (options.dateFrom && compareIsoDates(line.date, options.dateFrom) < 0) return false;
  if (options.dateTo && compareIsoDates(line.date, options.dateTo) > 0) return false;
  return true;
}

function compareKeepPriority(left: BankStatementLine, right: BankStatementLine): number {
  const created = clean(left.createDate).localeCompare(clean(right.createDate));
  if (created !== 0) return created;
  const sequence = String(left.sequence ?? "").localeCompare(String(right.sequence ?? ""), undefined, { numeric: true });
  if (sequence !== 0) return sequence;
  return left.id.localeCompare(right.id);
}

function accountKey(line: BankStatementLine): string {
  return [
    clean(line.bankAccountId ?? line.accountId),
    clean(line.journalId),
  ].join(":");
}

function sortedGroupKey(ids: string[]): string {
  return `bank-line-duplicates:${[...ids].sort().join(":")}`;
}

function riskRank(risk: DuplicateRiskLevel): number {
  return risk === "exact" ? 0 : risk === "probable" ? 1 : 2;
}

function uniqueLines(lines: BankStatementLine[]): BankStatementLine[] {
  const seen = new Set<string>();
  const out: BankStatementLine[] = [];
  for (const line of lines) {
    if (seen.has(line.id)) continue;
    seen.add(line.id);
    out.push(line);
  }
  return out;
}

function normalizeAmount(value: number | string | undefined): string {
  const raw = typeof value === "string" ? value.replace(",", ".").trim() : value;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return String(value ?? "").trim();
  return parsed.toFixed(2);
}

function normalizeCurrency(value: string | null | undefined): string {
  return clean(value || "UNKNOWN").toUpperCase();
}

function normalizeDate(value: string): string {
  return String(value).slice(0, 10);
}

function textFingerprint(value: string | null | undefined): string {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function clean(value: string | null | undefined): string {
  return String(value ?? "").trim();
}

function firstPresent(values: Array<string | null | undefined>): string | null {
  return uniquePresent(values)[0] ?? null;
}

function uniquePresent(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map(clean).filter(Boolean))].sort();
}

function compareIsoDates(left: string, right: string): number {
  return normalizeDate(left).localeCompare(normalizeDate(right));
}

function daysBetween(left: string, right: string): number {
  const leftTime = Date.parse(normalizeDate(left));
  const rightTime = Date.parse(normalizeDate(right));
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return Number.POSITIVE_INFINITY;
  return Math.round((leftTime - rightTime) / 86_400_000);
}

function jaccardSimilarity(left: string, right: string): number {
  const leftTokens = new Set(left.split(/\s+/).filter(Boolean));
  const rightTokens = new Set(right.split(/\s+/).filter(Boolean));
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  const intersection = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return intersection / union;
}
