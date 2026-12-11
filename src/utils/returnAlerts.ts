/** Client API — poll cảnh báo Yêu cầu trả hàng / Hoàn tiền mới. */

export type ReturnAlertItem = {
  id: string;
  orderSn: string;
  returnSn?: string;
  returnTrackingNumber?: string;
  shopId?: string;
  createdAt?: string;
};

export type ReturnAlertsResponse = {
  success: boolean;
  count: number;
  unnotified: ReturnAlertItem[];
  message?: string;
};

export type ProcessedCancelAlertItem = {
  id: string;
  orderSn: string;
  shopId?: string;
  createdAt?: string;
  basis?: 'printed' | 'handed_over' | 'printed_and_handed_over' | string;
  rawStatus?: string;
};

export type ProcessedCancelAlertsResponse = {
  success: boolean;
  count: number;
  unnotified: ProcessedCancelAlertItem[];
  message?: string;
};

function authHeaders(): HeadersInit {
  const token = localStorage.getItem('admin_token');
  return {
    Authorization: token ? `Bearer ${token}` : '',
    'Content-Type': 'application/json',
  };
}

export async function fetchReturnAlerts(signal?: AbortSignal): Promise<ReturnAlertsResponse | null> {
  try {
    const res = await fetch('/api/orders/return-alerts', {
      headers: authHeaders(),
      signal,
    });
    const data = (await res.json().catch(() => ({}))) as ReturnAlertsResponse;
    if (!res.ok || data?.success === false) return null;
    return {
      success: true,
      count: Number(data.count) || (Array.isArray(data.unnotified) ? data.unnotified.length : 0),
      unnotified: Array.isArray(data.unnotified) ? data.unnotified : [],
      message: data.message ? String(data.message) : undefined,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    return null;
  }
}

export async function fetchProcessedCancelAlerts(signal?: AbortSignal): Promise<ProcessedCancelAlertsResponse | null> {
  try {
    const res = await fetch('/api/orders/processed-cancel-alerts', {
      headers: authHeaders(),
      signal,
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => ({}))) as ProcessedCancelAlertsResponse;
    if (!res.ok || data?.success !== true) return null;
    return {
      success: true,
      count: Number(data.count) || (Array.isArray(data.unnotified) ? data.unnotified.length : 0),
      unnotified: Array.isArray(data.unnotified) ? data.unnotified : [],
      message: data.message ? String(data.message) : undefined,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    return null;
  }
}

export async function ackProcessedCancelAlerts(orderSns?: string[]): Promise<boolean> {
  try {
    const res = await fetch('/api/orders/processed-cancel-alerts-ack', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ orderSns: orderSns || [] }),
    });
    const data = (await res.json().catch(() => ({}))) as { success?: boolean };
    return res.ok && data?.success === true;
  } catch {
    return false;
  }
}

export async function ackReturnAlerts(ids?: string[]): Promise<void> {
  try {
    await fetch('/api/orders/return-alerts-ack', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ ids: ids || [], orderSns: ids || [] }),
    });
  } catch {
    /* ignore */
  }
}
