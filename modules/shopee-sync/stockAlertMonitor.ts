import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { emptyStockAlertReport, mergeStockAlertReports, type StockAlertReport } from './stockAlerts';

const KEY = 'shopee_stock_alert_monitor';
const TICK_MS = 30_000;
const LEASE_MS = 10 * 60_000;
const RESCAN_MS = 5 * 60_000;
type State = {
  _id: string;
  enabled: boolean;
  revision: string;
  nextAt: Date;
  leaseUntil?: Date;
  owner?: string;
  cursor?: string;
  progress?: StockAlertReport;
  report?: StockAlertReport;
  checkedAt?: Date;
  error?: string;
};

function stateCollection() {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) throw new Error('Kho dữ liệu chưa sẵn sàng.');
  // Dùng khóa _id sẵn có, không thêm index hay sửa collection tồn kho.
  return db.collection<State>('meta');
}

export async function getStockAlertStatus() {
  const state = await stateCollection().findOne({ _id: KEY }, { timeoutMS: 5000 });
  return {
    enabled: state?.enabled === true,
    checkedAt: state?.checkedAt ?? null,
    scanning: !!state?.enabled && (!!state.cursor || (state.leaseUntil?.getTime() ?? 0) > Date.now()),
    progress: state?.progress ?? null,
    report: state?.report ?? null,
    error: state?.error ?? null,
  };
}

export async function setStockAlertEnabled(enabled: boolean) {
  const coll = stateCollection();
  await coll.updateOne({ _id: KEY }, { $setOnInsert: { enabled: false, revision: randomUUID(), nextAt: new Date(0) } }, { upsert: true, timeoutMS: 5000 });
  await coll.updateOne({ _id: KEY, enabled: !enabled }, {
    $set: { enabled, revision: randomUUID(), nextAt: new Date(0) },
    // Giữ lease đang chạy để bật lại không tạo hai lô gọi API cùng lúc.
    $unset: { cursor: '', progress: '', report: '', checkedAt: '', error: '' },
  }, { timeoutMS: 5000 });
  return getStockAlertStatus();
}

export function startStockAlertMonitor(readPage: (cursor: string) => Promise<{ next: string; report: StockAlertReport }>) {
  let running = false;
  let warned = false;
  const tick = async () => {
    if (running || mongoose.connection.readyState !== 1) return;
    running = true;
    try {
      const coll = stateCollection();
      const now = new Date();
      const owner = randomUUID();
      const state = await coll.findOneAndUpdate({ _id: KEY, enabled: true, nextAt: { $lte: now },
        $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
      }, { $set: { owner, leaseUntil: new Date(now.getTime() + LEASE_MS) } }, { returnDocument: 'after', timeoutMS: 5000 });
      if (state) {
        const guard = { _id: KEY, owner, enabled: true, revision: state.revision };
        try {
          const page = await readPage(state.cursor ?? '');
          const report = mergeStockAlertReports(state.progress ?? emptyStockAlertReport(), page.report);
          if (page.next) {
            await coll.updateOne(guard, { $set: { cursor: page.next, progress: report, nextAt: new Date(Date.now() + TICK_MS) },
              $unset: { error: '' } }, { timeoutMS: 5000 });
          } else {
            await coll.updateOne(guard, { $set: { report, checkedAt: new Date(), nextAt: new Date(Date.now() + RESCAN_MS) },
              $unset: { cursor: '', progress: '', error: '' } }, { timeoutMS: 5000 });
          }
        } catch {
          await coll.updateOne(guard, { $set: { error: 'Chưa hoàn tất đối soát. Hệ thống sẽ thử lại sau.',
            nextAt: new Date(Date.now() + RESCAN_MS) } }, { timeoutMS: 5000 });
        } finally {
          await coll.updateOne({ _id: KEY, owner }, { $unset: { owner: '', leaseUntil: '' } }, { timeoutMS: 5000 });
        }
      }
      warned = false;
    } catch {
      if (!warned) console.warn('[StockAlerts] Không đọc hoặc lưu được trạng thái đối soát.');
      warned = true;
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), TICK_MS).unref();
}
