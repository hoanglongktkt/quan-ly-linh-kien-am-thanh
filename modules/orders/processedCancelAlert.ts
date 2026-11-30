export const PROCESSED_CANCEL_ALERT_PENDING = 'processed_cancel_alert_pending' as const;
export const PROCESSED_CANCEL_ALERT_AT = 'processed_cancel_alert_at' as const;

const CANCEL_RAW_STATUSES = new Set(['CANCELLED']);
const CANCEL_LOCAL_STATUSES = new Set(['cancelled']);
const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';

function truthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value !== 'string') return false;
  return ['true', '1', 'yes'].includes(value.trim().toLowerCase());
}

function rawStatus(order: Record<string, unknown> | null | undefined): string {
  return String(order?.shopee_order_status || order?.order_status || '').trim().toUpperCase();
}

function localDateKey(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}

export function coerceAlertDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (value != null && String(value).trim()) {
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

export function isProcessedOrder(order: Record<string, unknown> | null | undefined): boolean {
  return truthyFlag(order?.isPrinted) || truthyFlag(order?.is_printed) ||
    truthyFlag(order?.is_handed_over) || truthyFlag(order?.isHandedOverToCarrier) ||
    truthyFlag(order?.is_handed_over_to_carrier) || truthyFlag(order?.is_handed_over_to_courier);
}

export function shouldCreateProcessedCancelAlert({
  current,
  incoming,
  incomingRaw,
  eventAt,
  now = new Date(),
}: {
  current?: Record<string, unknown> | null;
  incoming?: Record<string, unknown> | null;
  incomingRaw?: string;
  eventAt?: Date | null;
  now?: Date;
}): boolean {
  const before = current || {};
  const next = incoming || {};
  const nextRaw = String(incomingRaw || rawStatus(next)).trim().toUpperCase();
  const previousRaw = rawStatus(before);
  if (!CANCEL_RAW_STATUSES.has(nextRaw)) return false;
  if (CANCEL_RAW_STATUSES.has(previousRaw) || CANCEL_LOCAL_STATUSES.has(String(before.status || '').toLowerCase())) return false;
  if (!isProcessedOrder(before)) return false;
  if (truthyFlag(before[PROCESSED_CANCEL_ALERT_PENDING])) return false;
  const beforeData = before.data && typeof before.data === 'object'
    ? before.data as Record<string, unknown>
    : {};
  const previousAlertAt = before[PROCESSED_CANCEL_ALERT_AT] ?? beforeData[PROCESSED_CANCEL_ALERT_AT];
  if ((before[PROCESSED_CANCEL_ALERT_PENDING] === false || beforeData[PROCESSED_CANCEL_ALERT_PENDING] === false) && previousAlertAt) return false;
  const occurredAt = eventAt || coerceAlertDate(
    next.last_shopee_update_at ?? next.update_time ?? next.updateTime ?? next.date,
  ) || now;
  if (localDateKey(occurredAt) !== localDateKey(now)) return false;
  const processedAt = coerceAlertDate(
    before.lastPrintedAt ?? before.last_printed_at ?? before.printedAt ?? before.printed_at ?? before.handedOverAt ?? before.handed_over_at ??
      beforeData.lastPrintedAt ?? beforeData.last_printed_at ?? beforeData.printedAt ?? beforeData.printed_at ?? beforeData.handedOverAt ?? beforeData.handed_over_at,
  );
  return !processedAt || localDateKey(processedAt) === localDateKey(occurredAt);
}

export function buildProcessedCancelAlertPatch(at = new Date()): Record<string, unknown> {
  const iso = at.toISOString();
  return {
    [PROCESSED_CANCEL_ALERT_PENDING]: true,
    [PROCESSED_CANCEL_ALERT_AT]: at,
    [`data.${PROCESSED_CANCEL_ALERT_PENDING}`]: true,
    [`data.${PROCESSED_CANCEL_ALERT_AT}`]: iso,
  };
}

export function normalizeProcessedCancelAlertKey(value: unknown): string {
  return String(value || '')
    .replace(/^pca-/i, '')
    .replace(/^shopee-/i, '')
    .replace(/-\d{10,}$/, '')
    .trim();
}
