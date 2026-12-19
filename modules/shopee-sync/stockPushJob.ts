import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { StockPushOutcome as Outcome } from './stockPushResults';

const KEY = 'shopee_manual_stock_push';
const LEASE_MS = 120_000;
const OPTIONS = { timeoutMS: 5000 };
type Counts = Record<Outcome, number>;
type Job = Counts & {
  _id: string; jobId?: string; status: 'idle' | 'queued' | 'running' | 'finished' | 'interrupted';
  owner?: string; leaseUntil?: Date; restartAfter?: Date; inFlight?: boolean;
  totalRows?: number; pendingRows?: number;
  notes: string[];
};
const emptyCounts = (): Counts => ({ sent: 0, skipped: 0, failed: 0, uncertain: 0 });
function collection() {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) throw new Error('MongoDB chưa sẵn sàng.');
  return db.collection<Job>('meta');
}
function display(job: Job | null) {
  if (!job?.jobId) return null;
  const { jobId, status, sent, skipped, failed, uncertain, totalRows, notes, restartAfter } = job;
  return { jobId, status, sent, skipped, failed, uncertain, totalRows, processedRows: sent + skipped + failed + uncertain, notes, restartAfter };
}
export async function readStockPushJob() {
  return display(await collection().findOne({ _id: KEY }, OPTIONS));
}
export async function enqueueStockPushJob(confirmedJobId?: string) {
  const coll = collection();
  try {
    await coll.updateOne({ _id: KEY }, { $setOnInsert: { status: 'idle', ...emptyCounts(), notes: [] } }, { ...OPTIONS, upsert: true });
  } catch (error) {
    if ((error as { code?: number })?.code !== 11000) throw error;
  }
  const next = await coll.findOneAndUpdate({ _id: KEY, $or: [
    { status: { $in: ['idle', 'finished'] } },
    ...(confirmedJobId ? [{ status: 'interrupted' as const, jobId: confirmedJobId, restartAfter: { $lte: new Date() } }] : []),
  ] }, { $set: { jobId: randomUUID(), status: 'queued', ...emptyCounts(), notes: [] },
    $unset: { owner: '', leaseUntil: '', restartAfter: '', inFlight: '', pendingRows: '', totalRows: '' },
  }, { ...OPTIONS, returnDocument: 'after' });
  return next ? display(next) : readStockPushJob();
}

type SendResult = { outcome: Outcome; note?: string };
// Lượt cũ chỉ có cờ inFlight và gửi một dòng mỗi yêu cầu.
const interruptPending = (restartAfter: Date) => [{ $set: {
  status: 'interrupted', restartAfter,
  uncertain: { $add: ['$uncertain', { $ifNull: ['$pendingRows', 1] }] },
} }];

export function startStockPushWorker(run: (controls: {
  renew: () => Promise<void>;
  beforeSend: (rows?: number) => Promise<void>;
  record: (results: SendResult | SendResult[], submittedRows?: number) => Promise<void>;
  setTotal: (totalRows: number) => Promise<void>;
}) => Promise<void>) {
  let ticking = false;
  const tick = async () => {
    if (ticking || mongoose.connection.readyState !== 1) return;
    ticking = true;
    try {
      const coll = collection();
      const now = new Date();
      const restartAfter = new Date(now.getTime() + LEASE_MS);
      // Không phát lại lệnh ghi của worker đã mất lease.
      await coll.updateOne({ _id: KEY, status: 'running', leaseUntil: { $lte: now }, inFlight: true }, interruptPending(restartAfter), OPTIONS);
      await coll.updateOne({ _id: KEY, status: 'running', leaseUntil: { $lte: now }, inFlight: { $ne: true } }, {
        $set: { status: 'interrupted', restartAfter },
      }, OPTIONS);
      const owner = randomUUID();
      const job = await coll.findOneAndUpdate({ _id: KEY, status: 'queued' }, {
        $set: { status: 'running', owner, leaseUntil: new Date(Date.now() + LEASE_MS) },
      }, { ...OPTIONS, returnDocument: 'after' });
      if (!job) return;
      const guard = () => ({ _id: KEY, jobId: job.jobId, owner, status: 'running' as const, leaseUntil: { $gt: new Date() } });
      const setLease = async (pendingRows: number) => {
        const result = await coll.updateOne({ ...guard(), inFlight: { $ne: true } }, {
          $set: { leaseUntil: new Date(Date.now() + LEASE_MS), inFlight: pendingRows > 0, pendingRows },
        }, OPTIONS);
        if (!result.matchedCount) throw new Error('Mất quyền chạy tác vụ.');
      };
      try {
        await run({
          renew: () => setLease(0),
          beforeSend: (rows = 1) => setLease(rows),
          setTotal: async (totalRows) => {
            const result = await coll.updateOne(guard(), { $set: { totalRows } }, OPTIONS);
            if (!result.matchedCount) throw new Error('Mất quyền chạy tác vụ.');
          },
          record: async (input, submittedRows = 0) => {
            const results = Array.isArray(input) ? input : [input];
            if (!results.length) return;
            const counts = emptyCounts();
            const notes: string[] = [];
            for (const { outcome, note } of results) {
              counts[outcome]++;
              if (note) notes.push(note);
            }
            const result = await coll.updateOne({ ...guard(),
              ...(submittedRows ? { inFlight: true, pendingRows: submittedRows } : { inFlight: { $ne: true } }),
            }, {
              $inc: counts,
              $set: { inFlight: false, pendingRows: 0, ...(counts.uncertain ? { status: 'interrupted', restartAfter: new Date(Date.now() + LEASE_MS) } : {}) },
              ...(notes.length ? { $push: { notes: { $each: notes, $slice: -20 } } } : {}),
            }, OPTIONS);
            if (!result.matchedCount || counts.uncertain) throw new Error('Đã dừng lượt đồng bộ.');
          },
        });
        await coll.updateOne({ ...guard(), inFlight: { $ne: true } }, { $set: { status: 'finished' } }, OPTIONS);
      } catch {
        // Nếu đã gửi nhưng không lưu được xác nhận thì kết quả vẫn chưa rõ.
        const pending = await coll.updateOne({ ...guard(), inFlight: true }, interruptPending(new Date(Date.now() + LEASE_MS)), OPTIONS);
        if (!pending.matchedCount) await coll.updateOne({ ...guard(), inFlight: { $ne: true } }, {
          $set: { status: 'interrupted', restartAfter: new Date(Date.now() + LEASE_MS) },
          $push: { notes: { $each: ['Không thể hoàn tất lượt đẩy tồn.'], $slice: -20 } },
        }, OPTIONS);
      }
    } catch {
      console.warn('[StockPushJob] Không thể đọc hoặc lưu trạng thái tác vụ.');
    } finally {
      ticking = false;
    }
  };
  void tick();
  setInterval(() => void tick(), 5000).unref();
}
