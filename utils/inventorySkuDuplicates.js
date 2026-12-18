const skuKey = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const rowId = (row) => String(row?.id ?? "").trim();

function childLists(row) {
  return [row.children, row.children_models].filter(Array.isArray);
}

/** Lập kế hoạch xóa một dòng sản phẩm hoặc một phân loại duy nhất. */
export function planInventoryRowDelete(products, target) {
  let match;
  for (const product of products) {
    const productId = rowId(product);
    const lists = childLists(product);
    const hits = lists.map((list) => list.filter((child) => rowId(child) === target.id));
    const root = productId === target.id;
    // parentId là ngữ cảnh định danh do UI gửi lên; dùng nó để bỏ qua bản sao
    // cùng id nằm ở nhóm khác, nhưng vẫn từ chối nhiều bản sao trong cùng nhóm.
    if (target.parentId !== undefined && target.parentId !== (root ? null : productId)) continue;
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
