import { useEffect, useState } from 'react';
import { Bell, Loader2 } from 'lucide-react';
import { parseJsonResponse } from '../utils/apiClient';
import type { StockAlertReport } from '../../modules/shopee-sync/stockAlerts';

const ENDPOINT = '/api/inventory/shopee-stock-alerts';
type Status = {
  enabled: boolean;
  checkedAt: string | null;
  scanning: boolean;
  progress: StockAlertReport | null;
  report: StockAlertReport | null;
  error: string | null;
};

async function requestStatus(enabled?: boolean, signal?: AbortSignal): Promise<Status> {
  const token = localStorage.getItem('admin_token');
  const res = await fetch(ENDPOINT, {
    signal,
    method: enabled === undefined ? 'GET' : 'PUT',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(enabled === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: enabled === undefined ? undefined : JSON.stringify({ enabled }),
  });
  if (res.status === 403) throw new Error('Chỉ quản trị viên được bật/tắt đối soát.');
  const data = await parseJsonResponse<Status>(res);
  if (!res.ok || typeof data?.enabled !== 'boolean') throw new Error(enabled === undefined
    ? 'Không đọc được trạng thái đối soát.' : 'Không lưu được trạng thái đối soát.');
  return data;
}

type ShopeeStockAlertsProps = {
  onSyncNow?: () => Promise<void>;
  syncNowBusy?: boolean;
};

export default function ShopeeStockAlerts({ onSyncNow, syncNowBusy = false }: ShopeeStockAlertsProps) {
  const [status, setStatus] = useState<Status | null>(null);
  const [readError, setReadError] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await requestStatus(undefined, controller.signal);
        if (!controller.signal.aborted) {
          setStatus(next);
          setReadError(false);
        }
      } catch {
        if (!controller.signal.aborted) setReadError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 30_000);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [busy]);

  const toggle = async () => {
    if (!status || busy || readError) return;
    setBusy(true);
    setSaveError('');
    try {
      setStatus(await requestStatus(!status.enabled));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Không lưu được trạng thái đối soát.');
    } finally {
      setBusy(false);
    }
  };

  const report = status?.report ?? status?.progress;
  const relinkCount = report?.relinkCount ?? 0;
  const rows = report ? [
    ...(report.brokenLinks ?? []).map((row) => ({ row, label: 'Cần liên kết lại' })),
    ...report.alerts.map((row) => ({ row, label: 'Lệch tồn' })),
    ...report.issues.map((row) => ({ row, label: 'Lỗi đọc' })),
  ] : [];
  return (
    <div className="relative">
      <div className="flex items-center gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex items-center gap-1.5 rounded-xl bg-slate-800 px-4 py-2.5 text-xs font-extrabold text-white hover:bg-slate-700">
          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
          Đồng bộ tồn kho · {readError || !status ? '—' : status.enabled ? 'Bật' : 'Tắt'}
          {!!status?.enabled && !!report?.mismatches && <span className="rounded-full bg-amber-300 px-1.5 text-slate-900">{report.mismatches} lệch</span>}
          {!!status?.enabled && relinkCount > 0 && <span className="rounded-full bg-red-100 px-1.5 text-red-800">{relinkCount} lỗi liên kết</span>}
          {!!status?.enabled && (!!report?.unreadable || !!status.error) && <span className="rounded-full bg-red-100 px-1.5 text-red-800">Lỗi đọc</span>}
        </button>
        <button type="button" onClick={() => { if (onSyncNow) void onSyncNow(); }}
          disabled={!onSyncNow || syncNowBusy}
          title="Đẩy toàn bộ tồn kho từ Kho gốc lên Shopee"
          className="flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-extrabold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300">
          <Loader2 className={`h-3.5 w-3.5 ${syncNowBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
          {syncNowBusy ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
        </button>
      </div>
      {open && (
        <section aria-label="Đối soát tồn kho Shopee" className="absolute right-0 z-30 mt-2 w-[min(26rem,calc(100vw-2rem))] space-y-2 rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-800 shadow-lg">
          <p>Chỉ đối soát Shopee với Kho gốc và báo lệch. Không tự thay đổi tồn ở hai bên.</p>
          <button type="button" role="switch" aria-checked={status?.enabled === true}
            disabled={!status || busy || readError} onClick={() => void toggle()}
            className="rounded-lg border border-slate-300 px-3 py-1.5 font-semibold disabled:opacity-50">
            {busy ? 'Đang lưu…' : status?.enabled ? 'Tắt đối soát' : 'Bật đối soát'}
          </button>
          {(readError || saveError) && <p role="alert" className="text-red-700">{saveError || 'Không đọc được trạng thái đối soát.'}</p>}
          {status?.enabled && <div aria-live="polite" className="space-y-2">
            {status.error && <p className="text-red-700">{status.error}</p>}
            {status.checkedAt && <p>Lần quét hoàn tất: {new Date(status.checkedAt).toLocaleString('vi-VN')}</p>}
            {(status.scanning || !status.checkedAt) && !status.error && <p>{status.scanning ? 'Đang đối soát theo lô…' : 'Đang chờ lượt đối soát đầu tiên…'}</p>}
            {report && <>
              <p>Đã xét {report.scanned} liên kết · Lệch {report.mismatches} · Lỗi liên kết {relinkCount} · Lỗi đọc {report.unreadable}</p>
              <ul className="max-h-60 space-y-1 overflow-y-auto">
                {rows.map(({ row, label }, index) => <li key={index} className="break-words rounded bg-slate-50 p-2">
                  <strong>{row.sku || row.itemId || 'Liên kết thiếu mã'}</strong> · {row.shopName || (row.shopId ? `Shop ${row.shopId}` : 'Chưa rõ gian hàng')}
                  <br /><strong>{label}:</strong> {row.reason || `Kho gốc: ${row.localStock} · Shopee: ${row.shopeeStock}`}
                </li>)}
              </ul>
              {rows.length < report.mismatches + report.unreadable + relinkCount && <p>Danh sách chỉ hiển thị mẫu; số tổng vẫn tính toàn bộ lượt quét.</p>}
            </>}
          </div>}
        </section>
      )}
    </div>
  );
}
