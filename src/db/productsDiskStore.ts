/**
 * Kho Gốc trên đĩa hosting (data/products.json) — không dùng Mongo Atlas.
 * Bật bằng PRODUCTS_STORAGE=disk | json | file
 */
import fs from "fs";
import path from "path";
import { createHash, randomUUID } from "node:crypto";
import { planBulkInventorySkuCleanup, planInventoryDuplicateSelection } from "../../utils/inventorySkuDuplicates.js";
import { getChannelListingsDiskPath } from "./channelListingsDiskStore.ts";
import { commitImportBatchFiles, commitPosStockEditFiles, recoverImportBatchFiles, withImportBatchFileLock } from "../../utils/importBatchFiles.js";
import { applyPosStockEdit, planPosStockEdit } from "../../modules/orders/posOrderEdit.ts";
import {
  normalizeProductSearchText,
  productRowMatchesSearch,
} from "../utils/productSearch.ts";

export function isProductsDiskMode(): boolean {
  // Mặc định disk (hosting) — Atlas free dễ đầy. Set PRODUCTS_STORAGE=mongo để dùng Atlas.
  const raw = process.env.PRODUCTS_STORAGE ?? process.env.PRODUCTS_DISK;
  if (raw == null || String(raw).trim() === "") return true;
  const v = String(raw).trim().toLowerCase();
  if (v === "mongo" || v === "atlas" || v === "0" || v === "false" || v === "off") {
    return false;
  }
  return (
    v === "disk" ||
    v === "json" ||
    v === "file" ||
    v === "1" ||
    v === "true" ||
    v === "on"
  );
}

let appRootResolved = "";
let productsCache: { mtimeMs: number; products: any[] } | null = null;
let writeChain: Promise<void> = Promise.resolve();

export function setProductsDiskAppRoot(appRoot: string): void {
  appRootResolved = String(appRoot || "").trim();
  productsCache = null;
}

function resolveAppRoot(): string {
  if (appRootResolved) return appRootResolved;
  return process.cwd();
}

export function getProductsDiskPath(): string {
  return path.join(resolveAppRoot(), "data", "products.json");
}

function ensureDataDir(): void {
  const dir = path.dirname(getProductsDiskPath());
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function normalizeProduct(p: any): any | null {
  if (!p || typeof p !== "object") return null;
  const id = String(p.id || "").trim();
  if (!id) return null;
  return { ...p, id };
}

/** Child kế thừa shopeeItemId / channels từ parent nếu thiếu (để sync stock/price không mất Mapping). */
export function inheritShopeeLinkFromParent(child: any, parent: any): any {
  if (!child || typeof child !== "object") return child;
  if (!parent || typeof parent !== "object") return child;
  const next = { ...child };
  if (!next.shopeeItemId && parent.shopeeItemId) next.shopeeItemId = parent.shopeeItemId;
  if (!next.shopeeId && parent.shopeeId) next.shopeeId = parent.shopeeId;
  if (!next.channels?.length && Array.isArray(parent.channels) && parent.channels.length) {
    next.channels = [...parent.channels];
  }
  if (!next.title && parent.title) next.title = parent.title;
  if (!next.imageUrl && parent.imageUrl) next.imageUrl = parent.imageUrl;
  if (!next.avatarUrl && parent.avatarUrl) next.avatarUrl = parent.avatarUrl;
  return next;
}

export function readProductsFromDisk(): any[] {
  const file = getProductsDiskPath();
  if (recoverImportBatchFiles(path.dirname(file))) productsCache = null;
  if (!fs.existsSync(file)) {
    productsCache = { mtimeMs: 0, products: [] };
    return [];
  }
  const st = fs.statSync(file);
  if (productsCache && productsCache.mtimeMs === st.mtimeMs) {
    return productsCache.products;
  }
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const parsed = raw.trim() ? JSON.parse(raw) : [];
    const products = (Array.isArray(parsed) ? parsed : [])
      .map(normalizeProduct)
      .filter(Boolean) as any[];
    productsCache = { mtimeMs: st.mtimeMs, products };
    return products;
  } catch (err: any) {
    console.error("[Products Disk] Đọc products.json thất bại:", err?.message || err);
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function writeProductsToDiskSync(products: any[]): void {
  ensureDataDir();
  const file = getProductsDiskPath();
  const list = (Array.isArray(products) ? products : [])
    .map(normalizeProduct)
    .filter(Boolean)
    .map((p) => stampInventorySortFields(p)) as any[];
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(list), "utf-8");
  fs.renameSync(tmp, file);
  try {
    const st = fs.statSync(file);
    productsCache = { mtimeMs: st.mtimeMs, products: list };
  } catch {
    productsCache = { mtimeMs: Date.now(), products: list };
  }
  console.log(`[Products Disk] WRITE OK — path=${file} count=${list.length}`);
}

export async function saveProductsToDisk(products: any[]): Promise<void> {
  const run = writeChain.then(() => {
    writeProductsToDiskSync(products);
  });
  writeChain = run.catch(() => undefined);
  await run;
}

/** Serialize the whole import read/modify/commit, not just the final file write. */
export async function withProductsDiskImportBatch<T>(
  work: (products: any[], commit: (products: any[], imports: any[], suppliers: any[]) => void) => T,
): Promise<T> {
  const run = writeChain.then(() => withImportBatchFileLock(path.dirname(getProductsDiskPath()), () => work(readProductsFromDisk(), (products, imports, suppliers) => {
    const list = products.map(normalizeProduct).filter(Boolean).map(stampInventorySortFields);
    try {
      commitImportBatchFiles(path.dirname(getProductsDiskPath()), {
        "products.json": list,
        "imports.json": imports,
        "suppliers.json": suppliers,
      });
    } finally {
      productsCache = null;
    }
  })));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

export function mutateInventorySkuDuplicatesOnDisk(
  plan: (rows: any[], requestedSku: string) => { revision?: string; targets?: Array<{ id: string }>; removed?: any[] } | null,
  requestedSku: string,
): Promise<{ status: number; deleted: string[]; skipped: number }> {
  const run = writeChain.then(() => withImportBatchFileLock(path.dirname(getProductsDiskPath()), () => {
    productsCache = null;
    const rows = readProductsFromDisk();
    const result = plan(rows, requestedSku);
    if (!result) return { status: 422, deleted: [], skipped: 0 };
    const targets = Array.isArray(result.targets) ? result.targets : [];
    const ids = new Set(targets.map((target) => String(target?.id || "").trim()).filter(Boolean));
    if (!ids.size) return { status: 200, deleted: [], skipped: 0 };
    const deleted: string[] = [];
    const next = rows.filter((product) => {
      const id = String(product?.id || "").trim();
      if (!ids.has(id)) return true;
      deleted.push(id);
      return false;
    });
    if (deleted.length !== ids.size) return { status: 409, deleted: [], skipped: 0 };
    writeProductsToDiskSync(next);
    productsCache = null;
    const remaining = new Set(readProductsFromDisk().map((product) => String(product?.id || "").trim()));
    if (deleted.some((id) => remaining.has(id))) return { status: 503, deleted: [], skipped: 0 };
    return { status: 200, deleted, skipped: Number(result.removed?.length || 0) - deleted.length };
  }));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

function readCleanupArray(file: string, optional = false): any[] {
  try {
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
      throw new Error("inventory_cleanup_invalid_snapshot");
    }
    return rows;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function cleanupBulkInventoryOnDisk(
  revision: string | null,
  lookupPosIds: (ids: string[]) => Promise<Set<string>>,
  scope?: string,
) {
  const file = getProductsDiskPath();
  const dir = path.dirname(file);
  const snapshot = (protectedPosIds: Set<string>) => {
    // Xem trước chỉ đọc, không kích hoạt phục hồi journal.
    if (fs.existsSync(path.join(dir, ".import-batch-journal.json"))) throw new Error("inventory_cleanup_pending_journal");
    const rows = readCleanupArray(file, true);
    const listings = readCleanupArray(getChannelListingsDiskPath(), true)
      .concat(readCleanupArray(path.join(dir, "product_listings.json"), true));
    const protectedIds = new Set(protectedPosIds);
    for (const listing of listings) {
      for (const id of [listing.linkedProductId, listing.linkedProduct?.id]) {
        if (id != null) protectedIds.add(String(id).trim());
      }
    }
    const plan = planBulkInventorySkuCleanup(rows, protectedIds, protectedPosIds, scope);
    if (!plan) return null;
    const hash = createHash("sha256").update(JSON.stringify([rows, plan.targets])).digest("hex");
    return { rows, plan, hash };
  };

  const initial = snapshot(new Set());
  if (!initial) return { status: 422 };
  // Một bản được POS bảo vệ có thể trở thành bản giữ; tra cả các ứng viên trong nhóm.
  const posIds = initial.plan.targets.length
    ? await lookupPosIds(initial.rows.map((row) => String(row.id ?? "").trim()).filter(Boolean))
    : new Set<string>();
  const current = snapshot(posIds);
  if (!current) return { status: 422 };
  if (initial.hash !== snapshot(new Set())?.hash) return { status: 409 };
  const result = { revision: current.hash, totalGroups: current.plan.totalGroups,
    remainingGroups: current.plan.remainingGroups, deleteCount: current.plan.targets.length,
    blocked: current.plan.blocked };
  if (!revision) return { status: 200, ...result };
  if (revision !== current.hash) return { status: 409 };
  if (!result.deleteCount) return { status: 200, ...result, deletedCount: 0 };

  const run = writeChain.then(() => withImportBatchFileLock(dir, () => {
    const fresh = snapshot(posIds);
    if (!fresh || fresh.hash !== revision) return { status: 409 };
    const ids = new Set(fresh.plan.targets);
    const removed = fresh.rows.flatMap((row, index) => ids.has(String(row.id).trim()) ? [{ row, index }] : []);
    if (removed.length !== ids.size) return { status: 409 };
    const batchId = randomUUID();
    const backupDir = path.join(dir, "inventory-cleanup-backups");
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, `${batchId}.json`), JSON.stringify({ revision, removed }),
      { flag: "wx", mode: 0o600, flush: true });
    const temp = `${file}.cleanup-${batchId}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(fresh.rows.filter((row) => !ids.has(String(row.id).trim()))),
      { flag: "wx", flush: true });
    fs.renameSync(temp, file);
    productsCache = null;
    return { status: 200, ...result, deletedCount: removed.length, batchId };
  }));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

export async function cleanupInventorySelectionOnDisk(
  targets: Array<{ id: string; parentId: string | null; sku: string }> | null,
  revision: string | null,
  actor: string,
  lookupPosIds: (ids: string[]) => Promise<Set<string>>,
) {
  const file = getProductsDiskPath();
  const dir = path.dirname(file);
  const snapshot = () => {
    if (fs.existsSync(path.join(dir, '.import-batch-journal.json'))) throw new Error('inventory_cleanup_pending_journal');
    const rows = readCleanupArray(file, true);
    const listings = readCleanupArray(getChannelListingsDiskPath(), true)
      .concat(readCleanupArray(path.join(dir, 'product_listings.json'), true));
    const linkedIds = new Set<string>();
    for (const listing of listings) {
      for (const id of [listing.linkedProductId, listing.linkedProduct?.id]) {
        if (id != null) linkedIds.add(String(id).trim());
      }
    }
    const hash = createHash('sha256').update(JSON.stringify([actor, targets, rows, listings])).digest('hex');
    return { rows, linkedIds, hash };
  };
  const before = snapshot();
  const candidates = targets ?? planInventoryDuplicateSelection(before.rows, null, new Set(), before.linkedIds).targets;
  if (!candidates) return { status: 422 };
  const ids = new Set(candidates.flatMap(({ id, parentId }) => parentId ? [id, parentId] : [id]));
  // Chế độ bảo trì phải dừng cả POS: file lock không bao phủ thao tác ghi MongoDB.
  const posIds = ids.size ? await lookupPosIds([...ids]) : new Set<string>();
  const reviewedHash = createHash('sha256').update(JSON.stringify([before.hash, [...posIds].sort()])).digest('hex');
  if (revision && revision !== reviewedHash) return { status: 409 };
  const check = () => {
    const current = snapshot();
    if (current.hash !== before.hash) return { status: 409 };
    const plan = planInventoryDuplicateSelection(current.rows, targets, posIds, current.linkedIds);
    if (plan.status !== 200) return { status: plan.status, message: plan.message };
    if (!targets) return { status: 200, targets: plan.targets?.filter(({ id }) => ids.has(id)) ?? [] };
    if (!revision) return { status: 200, revision: reviewedHash, review: plan.review };
    if (!plan.next || !plan.originals || !plan.review) throw new Error('inventory_cleanup_invalid_plan');
    const batchId = randomUUID();
    const backupDir = path.join(dir, 'inventory-cleanup-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, `${batchId}.json`), JSON.stringify({ revision, actor, targets, originals: plan.originals }),
      { flag: 'wx', mode: 0o600, flush: true });
    const temp = `${file}.cleanup-${batchId}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(plan.next), { flag: 'wx', flush: true });
    fs.renameSync(temp, file);
    productsCache = null;
    return { status: 200, batchId, deletedCount: targets.length };
  };
  if (!revision) return check();
  const run = writeChain.then(() => withImportBatchFileLock(dir, check));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

export function mutateInventoryRowOnDisk(plan: (rows: any[]) => { status: number; before?: any; next?: any }): Promise<number> {
  const run = writeChain.then(() => withImportBatchFileLock(path.dirname(getProductsDiskPath()), () => {
    productsCache = null;
    const rows = readProductsFromDisk();
    const result = plan(rows);
    if (result.status !== 200) return result.status;
    // Không đi qua upsert theo ID: các bản ghi khác phải được giữ nguyên.
    const index = rows.indexOf(result.before);
    if (index < 0) return 409;
    const next = rows.slice();
    next.splice(index, 1, ...(result.next ? [result.next] : []));
    writeProductsToDiskSync(next);
    productsCache = null;
    return plan(readProductsFromDisk()).status === 404 ? 200 : 503;
  }));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

export async function upsertProductsToDisk(products: any[]): Promise<number> {
  const incoming = (Array.isArray(products) ? products : [])
    .map(normalizeProduct)
    .filter(Boolean) as any[];
  if (incoming.length === 0) return 0;
  const run = writeChain.then(() => withImportBatchFileLock(path.dirname(getProductsDiskPath()), () => {
    const byId = new Map(readProductsFromDisk().map((p) => [String(p.id), p]));
    for (const p of incoming) byId.set(String(p.id), { ...byId.get(String(p.id)), ...p, id: p.id });
    writeProductsToDiskSync([...byId.values()]);
  }));
  writeChain = run.catch(() => undefined);
  await run;
  return incoming.length;
}

export async function applyPosStockEditOnDisk(
  orderId: string, revision: number, plan: ReturnType<typeof planPosStockEdit>,
) {
  const dataDir = path.dirname(getProductsDiskPath());
  const run = writeChain.then(() => withImportBatchFileLock(dataDir, () => {
    const products = readProductsFromDisk();
    const editFile = path.join(dataDir, "pos-stock-edits.json");
    const edits = new Map<string, { revision: number; allocations: Record<string, number>; stocks: Record<string, number> }>(
      fs.existsSync(editFile) ? JSON.parse(fs.readFileSync(editFile, "utf8")) : [],
    );
    const previous = edits.get(orderId);
    if (previous && previous.revision >= revision) return previous;
    const { changed, stocks, allocations } = applyPosStockEdit(products, plan);
    const result = { revision, stocks, allocations };
    edits.set(orderId, result);
    try {
      commitPosStockEditFiles(dataDir, {
        "products.json": products.map((p) => stampInventorySortFields(changed.get(p.id) || p)),
        "pos-stock-edits.json": [...edits],
      });
    } finally {
      productsCache = null;
    }
    return result;
  }));
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

const SKU_CHILD_KEYS = ["children", "children_models"] as const;

/**
 * Chỉ đổi field `sku` của đúng sản phẩm (cha hoặc phân loại).
 * Không ghi đè shopeeItemId / shopeeModelId / mapping sàn.
 */
export async function updateProductSkuOnDisk(
  productId: string,
  newSku: string,
): Promise<{ found: boolean; sku: string; target: "parent" | "child" | null }> {
  const id = String(productId || "").trim();
  const sku = String(newSku || "").trim();
  if (!id || !sku) return { found: false, sku, target: null };

  const current = readProductsFromDisk();
  let found = false;
  let target: "parent" | "child" | null = null;
  const next: any[] = [];

  for (const product of current) {
    if (found) {
      next.push(product);
      continue;
    }
    if (String(product?.id || "").trim() === id) {
      found = true;
      target = "parent";
      next.push({ ...product, sku });
      continue;
    }
    let childKey: (typeof SKU_CHILD_KEYS)[number] | null = null;
    let childIdx = -1;
    for (const key of SKU_CHILD_KEYS) {
      const list = product?.[key];
      if (!Array.isArray(list)) continue;
      const idx = list.findIndex((child: any) => String(child?.id || "").trim() === id);
      if (idx >= 0) {
        childKey = key;
        childIdx = idx;
        break;
      }
    }
    if (childKey && childIdx >= 0) {
      found = true;
      target = "child";
      const list = product[childKey] as any[];
      const children = list.map((child, index) =>
        index === childIdx ? { ...child, sku } : child,
      );
      next.push({ ...product, [childKey]: children });
      continue;
    }
    next.push(product);
  }

  if (!found) return { found: false, sku, target: null };
  await saveProductsToDisk(next);
  return { found: true, sku, target };
}

export async function deleteProductsByIdsFromDisk(ids: string[]): Promise<number> {
  const safe = new Set(ids.map((id) => String(id || "").trim()).filter(Boolean));
  if (safe.size === 0) return 0;
  const current = readProductsFromDisk();
  const kept = current.filter((p) => !safe.has(String(p.id || "").trim()));
  const deleted = current.length - kept.length;
  if (deleted > 0) await saveProductsToDisk(kept);
  return deleted;
}

export function countProductsOnDisk(): number {
  return readProductsFromDisk().length;
}

export type InventoryListSort = {
  sortBy?: string;
  order?: string;
};

function variationRows(product: any): any[] {
  for (const key of ["children", "children_models", "models", "variations"] as const) {
    const list = product?.[key];
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

function readPrice(row: any): number {
  const n = Number(row?.sellingPrice ?? row?.price ?? row?.original_price);
  return Number.isFinite(n) ? n : 0;
}

function readStock(row: any): number {
  const n = Number(row?.stock ?? row?.current_stock ?? row?.normal_stock);
  return Number.isFinite(n) ? n : 0;
}

/** Giá thấp nhất và tổng tồn — sản phẩm đơn lấy root, có phân loại lấy trong mảng biến thể. */
export function inventorySortMetrics(product: any): { min_price: number; total_stock: number } {
  const rows = variationRows(product);
  if (rows.length === 0) {
    return { min_price: readPrice(product), total_stock: readStock(product) };
  }
  let min = Infinity;
  let stock = 0;
  for (let i = 0; i < rows.length; i++) {
    const price = readPrice(rows[i]);
    if (price < min) min = price;
    stock += readStock(rows[i]);
  }
  return { min_price: Number.isFinite(min) ? min : 0, total_stock: stock };
}

/** Ghi min_price / total_stock lên root trước khi lưu, để sort không phụ thuộc cấu trúc phân loại. */
export function stampInventorySortFields(product: any): any {
  if (!product || typeof product !== "object") return product;
  try {
    const metrics = inventorySortMetrics(product);
    product.min_price = metrics.min_price;
    product.total_stock = metrics.total_stock;
  } catch (err) {
    console.warn("[Inventory Sort] stamp failed:", err instanceof Error ? err.message : err);
  }
  return product;
}

/** Khớp cột Tồn kho / Giá bán: tổng tồn phân loại, hoặc giá bán thấp nhất. */
export function inventorySortValue(product: any, sortBy: "stock" | "sellingPrice"): number {
  const metrics = inventorySortMetrics(product);
  return sortBy === "stock" ? metrics.total_stock : metrics.min_price;
}

function normalizeInventoryListSort(
  sort?: InventoryListSort | null,
): { sortBy: "stock" | "sellingPrice"; order: "asc" | "desc" } | null {
  const sortBy = sort?.sortBy === "stock" || sort?.sortBy === "sellingPrice" ? sort.sortBy : "";
  const order = sort?.order === "asc" || sort?.order === "desc" ? sort.order : "";
  if (!sortBy || !order) return null;
  return { sortBy, order };
}

/** Sort bản sao — không đụng mảng cache products.json. */
function sortInventoryRows(rows: any[], sort?: InventoryListSort | null): any[] {
  const spec = normalizeInventoryListSort(sort);
  if (!spec) return rows;
  const dir = spec.order === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = inventorySortValue(a, spec.sortBy);
    const vb = inventorySortValue(b, spec.sortBy);
    if (va !== vb) return (va - vb) * dir;
    return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
  });
}

export function loadProductsPageFromDisk(
  page = 1,
  pageSize = 50,
  search = "",
  sort?: InventoryListSort | null,
): {
  products: any[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
} {
  const all = readProductsFromDisk();
  const q = normalizeProductSearchText(search);
  const filtered = q ? all.filter((p) => productRowMatchesSearch(p, search)) : all;
  const sorted = sortInventoryRows(filtered, sort);
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeSize = Math.min(50, Math.max(1, Math.floor(Number(pageSize) || 50)));
  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(Math.max(0, total) / safeSize) || 1);
  const currentPage = Math.min(safePage, totalPages);
  const start = (currentPage - 1) * safeSize;
  return {
    products: sorted.slice(start, start + safeSize),
    total,
    page: currentPage,
    pageSize: safeSize,
    totalPages,
    hasMore: currentPage < totalPages,
  };
}

function productMatchKeys(p: any): string[] {
  const keys = [
    p?.id,
    p?.sku,
    p?.shopeeItemId,
    p?.shopeeModelId,
    p?.barcode,
  ];
  for (const c of Array.isArray(p?.children) ? p.children : []) {
    keys.push(c?.id, c?.sku, c?.shopeeModelId);
  }
  for (const c of Array.isArray(p?.children_models) ? p.children_models : []) {
    keys.push(c?.id, c?.sku, c?.shopeeModelId);
  }
  return keys.map((k) => String(k || "").trim()).filter(Boolean);
}

export function loadProductByIdFromDisk(productId: string): any | null {
  const id = String(productId || "").trim();
  if (!id) return null;
  const all = readProductsFromDisk();
  for (const p of all) {
    if (String(p.id || "").trim() === id) return p;
    if (String(p.shopeeItemId || "").trim() === id) return p;
    if (String(p.shopeeModelId || "").trim() === id) return p;
    for (const key of ["children", "children_models"] as const) {
      const list = Array.isArray(p[key]) ? p[key] : [];
      const child = list.find(
        (c: any) =>
          String(c?.id || "").trim() === id ||
          String(c?.shopeeModelId || "").trim() === id,
      );
      if (child) {
        return inheritShopeeLinkFromParent(child, p);
      }
    }
  }
  return null;
}

export function loadProductsByIdsFromDisk(
  productIds: string[],
  shopeeItemIds: string[] = [],
): any[] {
  const wanted = new Set(
    [...productIds, ...shopeeItemIds].map((v) => String(v || "").trim()).filter(Boolean),
  );
  if (wanted.size === 0) return [];
  return readProductsFromDisk().filter((p) =>
    productMatchKeys(p).some((k) => wanted.has(k) || wanted.has(`shopee-item-${k}`)),
  );
}

export function searchProductsFromDisk(query: string, limit = 40): any[] {
  const q = normalizeProductSearchText(query);
  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 40)));
  const all = readProductsFromDisk();
  if (!q) return all.slice(0, safeLimit);

  const scored: Array<{ p: any; score: number }> = [];
  for (const p of all) {
    if (!productRowMatchesSearch(p, query)) continue;
    const sku = normalizeProductSearchText(p.sku);
    const title = normalizeProductSearchText(p.title);
    let score = 0;
    if (sku === q) score = 300;
    else if (sku.startsWith(q)) score = 200;
    else if (sku.includes(q)) score = 120;
    else if (title.includes(q)) score = 80;
    else score = 90;
    scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, safeLimit).map((x) => x.p);
}

export async function applyImportStockAndPriceOnDisk(
  productId: string,
  quantityDelta: number,
  importPrice: number,
  opts?: { skuHint?: string },
): Promise<{
  product: any;
  oldStock: number;
  newStock: number;
  oldImportPrice: number;
  newImportPrice: number;
  target: "parent" | "child";
  parentId?: string;
  warehouse: "KhoGoc";
  collection: "products";
}> {
  const id = String(productId || "").trim();
  const skuHint = String(opts?.skuHint || "").trim();
  if (!id && !skuHint) throw new Error("Thiếu productId/sku để cập nhật Kho Gốc");
  const qty = Math.round(Number(quantityDelta) || 0);
  const price = Math.max(0, Math.round(Number(importPrice) || 0));

  const all = readProductsFromDisk();
  let parentIdx = -1;
  let mode: "parent" | "child" = "parent";
  let childKey: "children" | "children_models" | null = null;
  let childIdx = -1;

  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    const parentMatch =
      (id && String(p.id || "").trim() === id) ||
      (skuHint && String(p.sku || "").trim().toLowerCase() === skuHint.toLowerCase());
    const cKey: "children" | "children_models" | null =
      Array.isArray(p.children) && p.children.length
        ? "children"
        : Array.isArray(p.children_models) && p.children_models.length
          ? "children_models"
          : null;
    if (cKey) {
      const children = p[cKey] as any[];
      const cIdx = children.findIndex((c) => {
        const cid = String(c?.id || c?.shopeeModelId || "").trim();
        const csku = String(c?.sku || "").trim();
        return (id && cid === id) || (skuHint && csku.toLowerCase() === skuHint.toLowerCase());
      });
      if (cIdx >= 0) {
        parentIdx = i;
        mode = "child";
        childKey = cKey;
        childIdx = cIdx;
        break;
      }
    }
    if (parentMatch) {
      parentIdx = i;
      childKey = cKey;
      break;
    }
  }

  if (parentIdx < 0) {
    throw new Error(
      `Không tìm thấy sản phẩm trong Kho Gốc (disk). id=${id || "—"} sku=${skuHint || "—"}`,
    );
  }

  const parent = { ...all[parentIdx], id: String(all[parentIdx].id) };
  let productOut: any;
  let oldStock = 0;
  let newStock = 0;
  let oldImportPrice = 0;

  if (mode === "child" && childKey && childIdx >= 0) {
    const children = [...(parent[childKey] as any[])];
    const before = children[childIdx];
    oldStock = Math.max(0, Math.round(Number(before.stock) || 0));
    oldImportPrice = Math.max(0, Math.round(Number(before.importPrice) || 0));
    newStock = Math.max(0, oldStock + qty);
    const mergedChild = {
      ...before,
      id: before.id || id,
      stock: newStock,
      importPrice: price,
      status:
        newStock <= 0 && before.status !== "draft"
          ? "out_of_stock"
          : before.status === "out_of_stock"
            ? "active"
            : before.status,
      lastSynced: new Date().toISOString(),
    };
    children[childIdx] = mergedChild;
    const totalStock = children.reduce(
      (s, c) => s + Math.max(0, Math.round(Number(c.stock) || 0)),
      0,
    );
    all[parentIdx] = {
      ...parent,
      [childKey]: children,
      stock: totalStock,
      lastSynced: new Date().toISOString(),
    };
    productOut = mergedChild;
  } else {
    oldStock = Math.max(0, Math.round(Number(parent.stock) || 0));
    oldImportPrice = Math.max(0, Math.round(Number(parent.importPrice) || 0));
    newStock = Math.max(0, oldStock + qty);
    productOut = {
      ...parent,
      stock: newStock,
      importPrice: price,
      status:
        newStock <= 0 && parent.status !== "draft"
          ? "out_of_stock"
          : parent.status === "out_of_stock"
            ? "active"
            : parent.status,
      lastSynced: new Date().toISOString(),
    };
    all[parentIdx] = productOut;
  }

  await saveProductsToDisk(all);
  return {
    product: productOut,
    oldStock,
    newStock,
    oldImportPrice,
    newImportPrice: price,
    target: mode,
    parentId: String(parent.id),
    warehouse: "KhoGoc",
    collection: "products",
  };
}
