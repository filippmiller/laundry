/**
 * Retryable protocol/ACK mismatch error (extends TypeError so online->offline fallback preserves
 * the pre-allocated upload identity and idempotency keys rather than allocating a duplicate asset).
 */
export class EvidenceProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceProtocolError";
  }
}

const ACCEPTED_EVIDENCE_UPLOAD_STATUSES = new Set(["verified", "retained", "legal_hold"]);
// Matches Zod v4 z.uuid() RFC 4122/9562 version [1-8] and variant [89ab] nibbles.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateEvidenceRegisterAck(raw: unknown): string {
  if (!isPlainRecord(raw)) {
    throw new EvidenceProtocolError("Сервер вернул некорректный ответ при регистрации файла.");
  }
  const candidate = typeof raw.evidenceId === "string"
    ? raw.evidenceId
    : typeof raw.id === "string"
      ? raw.id
      : "";
  const evidenceId = candidate.trim();
  if (!evidenceId || !UUID_RE.test(evidenceId)) {
    throw new EvidenceProtocolError("Сервер не вернул корректный идентификатор зарегистрированного файла.");
  }
  return evidenceId;
}

export function validateEvidenceUploadAck(
  raw: unknown,
  expectedEvidenceId: string,
  expectedSha256?: string,
): { evidenceId: string; status: string; sha256: string } {
  if (!isPlainRecord(raw)) {
    throw new EvidenceProtocolError("Сервер не подтвердил сохранение файла доказательства.");
  }
  const ackId = typeof raw.evidenceId === "string"
    ? raw.evidenceId.trim()
    : typeof raw.id === "string"
      ? raw.id.trim()
      : "";
  const ackStatus = typeof raw.status === "string" ? raw.status.trim() : "";
  if (!ackId || ackId !== expectedEvidenceId || !ACCEPTED_EVIDENCE_UPLOAD_STATUSES.has(ackStatus)) {
    throw new EvidenceProtocolError("Сервер не подтвердил сохранение файла доказательства.");
  }
  if (typeof raw.sha256 !== "string" || !raw.sha256.trim()) {
    throw new EvidenceProtocolError("Сервер не вернул контрольную сумму SHA-256 файла доказательства.");
  }
  const ackSha = raw.sha256.trim();
  if (expectedSha256 && ackSha !== expectedSha256) {
    throw new EvidenceProtocolError("Сервер вернул несовпадающий SHA-256 файла доказательства.");
  }
  return { evidenceId: ackId, status: ackStatus, sha256: ackSha };
}
