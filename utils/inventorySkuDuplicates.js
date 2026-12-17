import { createHash } from "node:crypto";

const skuKey = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const rowId = (row) => String(row?.id ?? "").trim();

function childLists(row) {
  return [row.children, row.children_models].filter(Array.isArray);
}

export const DUPLICATE_SCAN_LIMIT = 30_000;

export function findInventorySkuDuplicates(products) {
  const bySku = new Map();
  let scanned = 0;
  const deadline = Date.now() + 2_000;
  const add = (row, parent = null) => {
    if (++scanned > 150_000 || Date.now() > deadline) return false;
    const sku = skuKey(row?.sku);
    const id = rowId(row);
    if (!sku || !id) return true;
    const bucket = bySku.get(sku) ?? [];
    bucket.push({
      id,
      parentId: parent ? rowId(parent) : null,
      sku: String(row.sku),
      title: String(row.title || row.name || parent?.title || ""),
      parentTitle: parent ? String(parent.title || parent.name || "") : null,
      modelName: String(row.modelName || ""),
      removesParent: parent ? childLists(parent).every((list) => !list.length || (list.length === 1 && rowId(list[0]) === id)) : false,
      variantCount: parent ? 0 : Math.max(0, ...childLists(row).map((list) => list.length)),
    });
    bySku.set(sku, bucket);
    return true;
  };

  if (products.length > DUPLICATE_SCAN_LIMIT) return null;
  for (const product of products) {
    if (!add(product)) return null;
    const mirrored = new Set();
    for (const [index, list] of childLists(product).entries()) {
      for (const child of list) {
        if (Date.now() > deadline) return null;
        const key = JSON.stringify([rowId(child), skuKey(child?.sku)]);
        // Một phân loại lưu ở cả hai mảng chỉ được tính một lần.
        if (index > 0 && mirrored.has(key)) continue;
        if (!add(child, product)) return null;
        if (index === 0) mirrored.add(key);
      }
    }
  }
  const groups = [];
  for (const [sku, rows] of bySku) {
    if (rows.length >= 2) groups.push({ sku, rows });
  }
  return groups;
}

export function paginateInventorySkuDuplicates(groups, requestedPage, pageSize = 100) {
  const totalRows = groups.reduce((total, group) => total + group.rows.length, 0);
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  const end = start + pageSize;
  let offset = 0;
  const pageGroups = [];
  // Giới hạn theo số bản ghi, kể cả khi một SKU chiếm nhiều trang.
  for (const { sku, rows } of groups) {
    if (offset >= end) break;
    if (offset + rows.length > start) {
      pageGroups.push({ sku, totalRows: rows.length, rows: rows.slice(Math.max(0, start - offset), end - offset) });
    }
    offset += rows.length;
  }
  return { groups: pageGroups, totalGroups: groups.length, totalRows, page, totalPages };
}

export function planInventorySkuDuplicateCleanup(products, requestedSku) {
  const groups = findInventorySkuDuplicates(products);
  if (!groups) return null;
  const group = groups.find(({ sku }) => sku === skuKey(requestedSku));
  const rows = group?.rows ?? [];
  const nested = rows.filter((row) => row.parentId !== null);
  const candidates = rows.filter((row) => row.parentId === null && row.variantCount === 0);
  const counts = new Map();
  for (const product of products) counts.set(rowId(product), (counts.get(rowId(product)) ?? 0) + 1);
  // Chỉ xóa dòng độc lập có định danh duy nhất; không tự xóa sản phẩm cha hay phân loại bên trong cha.
  const targets = (nested.length ? candidates : candidates.slice(1))
    .filter(({ id }) => counts.get(id) === 1).slice(0, 50);
  const ids = new Set(targets.map(({ id }) => id));
  const removed = products.filter((product) => ids.has(rowId(product)));
  const keptCount = nested.length ? 1 : Number(candidates.length > 0);
  const revision = createHash("sha256").update(JSON.stringify([rows, targets])).digest("hex");
  return { revision, targets, removed, skipped: Math.max(0, rows.length - targets.length - keptCount) };
}

export function planInventoryRowDelete(products, target) {
  let match;
  for (const product of products) {
    const lists = childLists(product);
    const hits = lists.map((list) => list.filter((child) => rowId(child) === target.id));
    const root = rowId(product) === target.id;
    const child = hits.find((list) => list.length)?.[0];
    if (!root && !child) continue;
    if (match || (root && child) || hits.some((list) => list.length > 1)) return { status: 409 };
    if (child && hits.some((list) => list.some((copy) => skuKey(copy.sku) !== skuKey(child.sku)))) {
      return { status: 409 };
    }
    match = { product, row: root ? product : child, root };
  }
  if (!match) return { status: 404 };
  const { product, row, root } = match;
  if (target.parentId !== undefined && target.parentId !== (root ? null : rowId(product))) return { status: 409 };
  if (target.expectedSku !== undefined && skuKey(row.sku) !== skuKey(target.expectedSku)) return { status: 409 };
  let next = null;
  if (!root) {
    next = { ...product };
    for (const field of ["children", "children_models"]) {
      if (Array.isArray(next[field])) next[field] = next[field].filter((child) => rowId(child) !== target.id);
    }
    const remaining = childLists(next).find((list) => list.length);
    if (!remaining) next = null;
    else next.stock = remaining.reduce((sum, child) => sum + (Number(child?.stock) || 0), 0);
  }
  if (target.removesParent !== undefined && target.removesParent !== (!root && next === null)) return { status: 409 };
  if (target.variantCount !== undefined && root && target.variantCount !== Math.max(0, ...childLists(product).map((list) => list.length))) {
    return { status: 409 };
  }
  return { status: 200, before: product, next };
}
