import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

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

export function planBulkInventorySkuCleanup(products, protectedIds, protectedPosIds = protectedIds, scope) {
  const groups = findInventorySkuDuplicates(products);
  if (!groups) return null;
  const counts = new Map();
  const roots = new Map();
  const rootCounts = new Map();
  const childrenById = new Map();
  const count = (row) => counts.set(rowId(row), (counts.get(rowId(row)) ?? 0) + 1);
  for (const product of products) {
    const id = rowId(product);
    count(product);
    roots.set(id, product);
    rootCounts.set(id, (rootCounts.get(id) ?? 0) + 1);
    for (const [listIndex, list] of childLists(product).entries()) {
      for (const child of list) {
        count(child);
        const childId = rowId(child);
        const hits = childrenById.get(childId) ?? [];
        hits.push({ child, parent: product, listIndex });
        childrenById.set(childId, hits);
      }
    }
  }
  const comparableModel = (row) => Object.fromEntries(Object.entries(row).filter(([key, value]) =>
    !['sku', 'title', 'name', 'modelName', 'createdAt', 'updatedAt', 'lastSynced'].includes(key) &&
    !(['children', 'children_models'].includes(key) && Array.isArray(value) && value.length === 0)));
  const checkShopeeRoot = ({ id, sku, parentId, variantCount }) => {
    const model = /^shopee-item-(\d+)-model-(\d+)$/.exec(id);
    const hits = childrenById.get(id) ?? [];
    if (!model || parentId !== null || !hits.length) return null;
    const parent = hits[0].parent;
    const expectedParent = `shopee-item-${model[1]}`;
    const root = roots.get(id);
    if (variantCount || rootCounts.get(id) !== 1 || rowId(parent) !== expectedParent ||
        rootCounts.get(expectedParent) !== 1 || hits.length > 2 ||
        new Set(hits.map((hit) => hit.listIndex)).size !== hits.length ||
        ['models', 'variations'].some((key) => root[key]?.length) ||
        hits.some(({ child, parent: owner }) => owner !== parent || skuKey(child.sku) !== skuKey(sku))) return 'identity';
    if (protectedPosIds.has(id) || Object.keys(root).some((key) => /reserv|allocat/i.test(key) && Boolean(root[key]))) return 'pos';
    if (!Number.isFinite(root.stock) || root.stock < 0 || hits.some(({ child }) =>
      ['stock', 'total_stock', 'sellingPrice', 'importPrice'].some((key) => !isDeepStrictEqual(child[key], root[key])))) return 'stockOrPrice';
    // Tên hiển thị có thể khác cách ghép. Mapping theo ID vẫn trỏ được tới biến thể cùng ID.
    const fields = comparableModel(root);
    return hits.every(({ child }) => isDeepStrictEqual(comparableModel(child), fields)) ? 'redundant' : 'differentData';
  };
  const targets = [];
  const blocked = { identity: 0, pos: 0, stockOrPrice: 0, differentData: 0, other: 0 };
  let remainingGroups = 0;
  // Chỉ coi các bản giống nhau về nghiệp vụ là bản dư; giữ nguyên mọi trường khác.
  const signature = (product) => JSON.stringify(Object.keys(product).sort()
    .filter((key) => !["id", "sku", "createdAt", "updatedAt"].includes(key))
    .map((key) => [key, product[key]]));
  for (const { rows } of groups) {
    const scopedShopeeOnly = scope === 'shopee-standalone-with-parent';
    const allStandalone = scope === 'all-standalone-duplicates';
    const eligible = ({ id, parentId, variantCount }) => {
      const product = roots.get(id);
      return parentId === null && variantCount === 0 && counts.get(id) === 1 &&
        !protectedIds.has(id) && product.stock === 0 && (product.total_stock == null || product.total_stock === 0) &&
        !Object.keys(product).some((key) => /shopee|tiktok|woo|channel|reserv|allocat|mapping|linked/i.test(key) &&
          (Array.isArray(product[key]) ? product[key].length > 0 : Boolean(product[key])));
    };
    if (scopedShopeeOnly && !rows.some((row) => checkShopeeRoot(row))) continue;
    const nestedRows = rows.filter((row) => row.parentId !== null);
    const standaloneRows = rows.filter((row) => row.parentId === null && row.variantCount === 0);
    const keeper = allStandalone
      ? (standaloneRows.find((row) => eligible(row)) ?? standaloneRows.find((row) => !eligible(row)) ?? standaloneRows[0])
      : rows.find((row) => !eligible(row)) ?? rows[0];
    const rootKeeper = keeper && keeper.parentId === null ? roots.get(keeper.id) : null;
    const before = targets.length;
    const reasons = new Set();
    if (!allStandalone) {
      for (const row of rows) {
        const check = checkShopeeRoot(row);
        if (check === 'redundant') targets.push(row.id);
        else if (check) reasons.add(check);
      }
    }
    if (allStandalone && keeper && rootKeeper) {
      for (const row of standaloneRows) {
        if (row !== keeper && eligible(row)) targets.push(row.id);
      }
    } else if (!scopedShopeeOnly && rootKeeper && !keeper.variantCount && counts.get(keeper.id) === 1) {
      // So sánh riêng tồn để có thể giữ bản có tồn và bỏ bản tương đương tồn 0.
      const key = signature({ ...rootKeeper, stock: 0 });
      for (const row of rows) {
        if (row !== keeper && eligible(row) && signature(roots.get(row.id)) === key) targets.push(row.id);
      }
    }
    if (rows.length - (targets.length - before) > 1) {
      remainingGroups++;
      if (!reasons.size) reasons.add('other');
      for (const reason of reasons) blocked[reason]++;
    }
  }
  return { targets, totalGroups: groups.length, remainingGroups, blocked };
}

export const inventoryDuplicateSelectionKey = ({ sku, id, parentId }) => JSON.stringify([skuKey(sku), parentId, id]);
export const INVENTORY_DUPLICATE_SELECTION_LIMIT = 5_000;

export function planInventoryDuplicateSelection(products, selection, posIds, linkedIds) {
  const groups = findInventorySkuDuplicates(products);
  if (!groups) return { status: 422 };
  const roots = new Map();
  const positions = new Map();
  const add = (row, parent, field) => {
    const id = rowId(row);
    const hits = positions.get(id) ?? [];
    hits.push({ row, parent, field });
    positions.set(id, hits);
  };
  for (const root of products) {
    const id = rowId(root);
    roots.set(id, (roots.get(id) ?? 0) + 1);
    add(root, null, null);
    for (const field of ['children', 'children_models']) {
      if (Array.isArray(root[field])) for (const child of root[field]) add(child, root, field);
    }
  }
  const resolve = (entry) => {
    const hits = positions.get(entry.id) ?? [];
    const rootHits = hits.filter(({ parent }) => !parent);
    const childHits = hits.filter(({ parent }) => parent);
    const childOwner = childHits[0]?.parent;
    const validChild = childOwner && roots.get(rowId(childOwner)) === 1 &&
      childHits.every(({ parent, row }) => parent === childOwner && skuKey(row.sku) === skuKey(entry.sku)) &&
      new Set(childHits.map(({ field }) => field)).size === childHits.length;
    const model = /^shopee-item-(\d+)-model-\d+$/.exec(entry.id);
    const sameModel = rootHits.length === 1 && validChild && model &&
      rowId(childOwner) === `shopee-item-${model[1]}` && skuKey(rootHits[0].row.sku) === skuKey(entry.sku);
    const match = entry.parentId === null
      ? rootHits.length === 1 && (!childHits.length || sameModel) && rootHits[0]
      : validChild && rowId(childOwner) === entry.parentId && !rootHits.length && childHits[0];
    if (!match || skuKey(match.row.sku) !== skuKey(entry.sku)) return { reason: 'Không xác định được duy nhất dòng cần xóa.' };
    if (entry.variantCount || (!match.parent && ['models', 'variations'].some((field) => match.row[field]?.length))) {
      return { reason: 'Dòng này là sản phẩm cha có phân loại.' };
    }
    if (posIds.has(entry.id) || (entry.parentId && posIds.has(entry.parentId)) ||
        (match.parent ? childHits : [match]).some(({ row }) => Object.keys(row).some((key) =>
          /reserv|allocat/i.test(key) && Boolean(row[key])))) return { reason: 'Có tham chiếu hoặc giữ chỗ POS.' };
    return { ...match, mappingRisk: linkedIds.has(entry.id) && !sameModel };
  };
  if (!selection) {
    const targets = [];
    for (const { rows } of groups) {
      const candidates = rows.map((row) => ({ row, match: resolve(row) }));
      // Chỉ đề xuất xóa root; người dùng có thể chọn biến thể khi đã xem tác động.
      const keepers = candidates.filter(({ row, match }) => row.parentId !== null || match.reason || match.mappingRisk);
      const keeper = keepers.length === 1 ? keepers[0] : keepers.length === 0 ? candidates[0] : null;
      if (!keeper) continue;
      for (const candidate of candidates) {
        if (candidate !== keeper && candidate.row.parentId === null && !candidate.match.reason) {
          const { id, parentId, sku } = candidate.row;
          targets.push({ id, parentId, sku });
        }
      }
    }
    return targets.length > INVENTORY_DUPLICATE_SELECTION_LIMIT ? { status: 422 } : { status: 200, targets };
  }
  const pending = new Set(selection.map(inventoryDuplicateSelectionKey));
  if (pending.size !== selection.length) return { status: 409, message: 'Danh sách chứa dòng chọn lặp.' };
  const rootDeletes = new Set();
  const childDeletes = new Map();
  const review = [];
  const describe = (entry) => {
    const hits = positions.get(entry.id) ?? [];
    const row = hits.find(({ parent, row }) => (parent ? rowId(parent) : null) === entry.parentId && skuKey(row.sku) === skuKey(entry.sku))?.row;
    return { ...entry, stock: row?.stock, sellingPrice: row?.sellingPrice, importPrice: row?.importPrice };
  };
  for (const { sku, rows } of groups) {
    const chosen = [];
    const kept = [];
    for (const entry of rows) {
      if (!pending.delete(inventoryDuplicateSelectionKey(entry))) { kept.push(entry); continue; }
      const match = resolve(entry);
      if (match.reason) return { status: 409, message: `SKU ${sku}: ${match.reason} Bỏ chọn dòng này và thử lại.` };
      if (match.parent) {
        const ids = childDeletes.get(match.parent) ?? new Set();
        ids.add(entry.id);
        childDeletes.set(match.parent, ids);
      } else rootDeletes.add(match.row);
      chosen.push({ ...describe(entry), mappingRisk: match.mappingRisk });
    }
    if (!chosen.length) continue;
    if (!kept.length) return { status: 409, message: `SKU ${sku}: phải giữ lại ít nhất một dòng.` };
    review.push({ sku, chosen, kept: kept.map(describe) });
  }
  if (pending.size) return { status: 409, message: 'Có dòng đã chọn không còn nằm trong nhóm SKU trùng. Hãy tải lại danh sách.' };
  const originals = [];
  const next = [];
  for (const [index, product] of products.entries()) {
    const children = childDeletes.get(product);
    if (!children && !rootDeletes.has(product)) { next.push(product); continue; }
    originals.push({ index, product });
    if (!children) continue;
    const updated = { ...product };
    for (const field of ['children', 'children_models']) {
      if (Array.isArray(product[field])) updated[field] = product[field].filter((child) => !children.has(rowId(child)));
    }
    const remaining = childLists(updated).find((list) => list.length);
    if (!remaining) return { status: 409, message: `Sản phẩm ${rowId(product)} phải giữ lại ít nhất một phân loại.` };
    updated.stock = remaining.reduce((sum, child) => sum + (Number(child?.stock) || 0), 0);
    next.push(updated);
  }
  return { status: 200, next, originals, review };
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
