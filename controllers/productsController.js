/**
 * Controllers: products warehouse API.
 * Phase 4 — tách từ server.ts.
 */
import {
  detectStockPriceChanges,
  findProductRowById,
  pushProductStockPriceToShopeeImmediate,
  enqueueShopeeStockPriceSync,
  resolveProductWithShopeeMapping,
} from "../services/stockSyncQueue.js";

import { DUPLICATE_SCAN_LIMIT, INVENTORY_DUPLICATE_SELECTION_LIMIT, findInventorySkuDuplicates, paginateInventorySkuDuplicates, planInventoryRowDelete, planInventorySkuDuplicateCleanup } from "../utils/inventorySkuDuplicates.js";

const PRODUCTS_PAGE_SIZE_DEFAULT = 50;
const PRODUCTS_PAGE_SIZE_MAX = 50;

/** Deps từ server.ts (Mongo/product helpers chưa tách hết). */
let deps = {
  loadProducts: async () => [],
  loadProductsByIdsFromStore: async () => [],
  saveProducts: async () => {},
  getProductChildrenList: () => [],
  inheritShopeeLinkFromParent: (child) => child,
  mergeProductPatch: (p, patch) => ({ ...p, ...patch }),
  applyBulkProductUpdate: (p, opts) => p,
  flattenProductsForStockSync: (products) => products,
  upsertProductsToStoreAsync: async () => {},
  updateProductSkuFieldOnly: async () => ({ found: false, sku: "", target: null }),
  loadInventorySkuScanRows: async () => { throw new Error("inventory_scan_unavailable"); },
  mutateInventoryRowInStore: async () => { throw new Error("inventory_delete_unavailable"); },
  mutateInventorySkuDuplicatesInStore: async () => { throw new Error("inventory_duplicate_cleanup_unavailable"); },
  loadProductsPageFromStore: async () => ({
    products: [],
    page: 1,
    pageSize: PRODUCTS_PAGE_SIZE_DEFAULT,
    total: 0,
    totalPages: 0,
    hasMore: false,
  }),
  searchProductsFromStore: async () => [],
  withLocalDbTimeout: async (p) => p,
  isProductsDiskMode: () => false,
  isMongoReady: () => false,
  getProductsDiskPath: () => "",
  reloadCachesFromDb: async () => {},
  loadLocalInventoryCache: async () => ({ products: [], listings: [], updatedAt: "" }),
  refreshCache: async () => ({ updatedAt: "" }),
  enrichChannelListingsWithMaster: (listings) => listings,
  backupInventoryBeforeDestructiveAction: async () => "",
  writeInventoryAudit: () => {},
  writeChannelListingsDb: async () => {},
  writeProductListingsDb: () => {},
  pushStockUpdatesToShopee: async () => ({
    ok: true,
    pushed: 0,
    errors: [],
    warnings: [],
    staleSkus: [],
  }),
  resolveShopeeTokenShopId: () => null,
  resolveShopeeShopIdsForSync: () => [],
  listAuthorizedShopeeShopIds: () => [],
  getShopeeUnauthorizedShopMessage: () =>
    "Chưa có shop Shopee được ủy quyền. Vào mục Cài đặt → Ủy quyền lại Shop Shopee.",
  isShopeeConfigValid: () => false,
  isStaleShopeeItemErrorText: () => false,
  sendApiErrorJson: (res, err, status) =>
    res.status(status).json({ success: false, message: err?.message || String(err) }),
  getValidShopeeAccessToken: async () => null,
  syncProductToShopee: async () => [],
  syncProductToWoo: async () => [],
  syncProductToTikTok: async () => [],
};

export function initProductsController(partial) {
  deps = { ...deps, ...partial };
}

export { PRODUCTS_PAGE_SIZE_DEFAULT, PRODUCTS_PAGE_SIZE_MAX };

const SKU_DUPLICATE_MESSAGE =
  "Mã SKU này đã tồn tại cho một sản phẩm khác trong kho!";

function normalizeSkuKey(sku) {
  return String(sku ?? "")
    .trim()
    .toLowerCase();
}

function getChildrenList(product) {
  if (typeof deps.getProductChildrenList === "function") {
    const fromDeps = deps.getProductChildrenList(product);
    if (Array.isArray(fromDeps) && fromDeps.length) return fromDeps;
  }
  if (Array.isArray(product?.children) && product.children.length) return product.children;
  if (Array.isArray(product?.children_models) && product.children_models.length) {
    return product.children_models;
  }
  return [];
}

/**
 * Kiểm tra SKU đã thuộc sản phẩm khác chưa (parent + children).
 * @param {string} sku
 * @param {string|null} excludeId — ID đang sửa (bỏ qua chính nó)
 * @returns {Promise<boolean>}
 */
async function isSkuTakenByOtherProduct(sku, excludeId = null) {
  const skuNorm = normalizeSkuKey(sku);
  if (!skuNorm) return false;

  let hits = [];
  try {
    hits = await deps.searchProductsFromStore(sku, 50);
  } catch (searchErr) {
    console.warn(
      "[Products API] SKU search failed:",
      searchErr?.message || searchErr,
    );
    hits = [];
  }
  if (!Array.isArray(hits)) hits = [];

  const exclude = excludeId != null && String(excludeId).trim() ? String(excludeId) : null;

  const rowMatches = (row) => {
    const id = String(row?.id ?? "").trim();
    if (!id) return false;
    if (exclude && id === exclude) return false;
    return normalizeSkuKey(row?.sku) === skuNorm;
  };

  for (const p of hits) {
    if (rowMatches(p)) return true;
    const children = getChildrenList(p);
    // Giới hạn duyệt children để tránh vòng lặp treo trên parent lỗi dữ liệu.
    const maxChildren = Math.min(children.length, 500);
    for (let i = 0; i < maxChildren; i++) {
      if (rowMatches(children[i])) return true;
    }
  }
  return false;
}

/** Số dòng phân loại tối đa cho 1 sản phẩm — chặn payload rác. */
const MAX_VARIANT_ROWS = 50;
/** Số SKU kiểm tra trùng song song mỗi lượt + nghỉ giữa các lượt (chống rate limit DB). */
const SKU_CHECK_BATCH_SIZE = 5;
const SKU_CHECK_BATCH_DELAY_MS = 60;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Kiểm tra trùng SKU theo lô cho cả sản phẩm cha lẫn các phân loại.
 * @returns {Promise<string|null>} SKU đầu tiên bị trùng, hoặc null.
 */
async function findFirstTakenSku(skus, excludeId = null) {
  const pending = [];
  const seen = new Set();
  for (const raw of Array.isArray(skus) ? skus : []) {
    const key = normalizeSkuKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    pending.push(String(raw).trim());
    if (pending.length >= MAX_VARIANT_ROWS + 1) break;
  }

  for (let i = 0; i < pending.length; i += SKU_CHECK_BATCH_SIZE) {
    const batch = pending.slice(i, i + SKU_CHECK_BATCH_SIZE);
    const results = await Promise.all(
      batch.map((sku) => isSkuTakenByOtherProduct(sku, excludeId)),
    );
    const hit = results.findIndex(Boolean);
    if (hit >= 0) return batch[hit];
    if (i + SKU_CHECK_BATCH_SIZE < pending.length) {
      await sleep(SKU_CHECK_BATCH_DELAY_MS);
    }
  }
  return null;
}

function toNonNegativeInt(value) {
  return Math.max(0, Math.round(Number(value) || 0));
}

/** Lấy mảng phân loại từ body — chấp nhận `children`, `variations`, `variants`. */
function pickVariantRowsFromBody(body) {
  for (const key of ["children", "variations", "variants"]) {
    if (Array.isArray(body?.[key]) && body[key].length > 0) return body[key];
  }
  return [];
}

/**
 * Chuẩn hoá dòng phân loại về đúng shape `children` mà Shopee sync đang dùng
 * (title "Tên cha - Tên phân loại", modelName, parentSku) để Search/POS nhận dạng được.
 * @returns {{ rows: any[] } | { error: string, message: string }}
 */
function normalizeVariantRows(rawRows, parent) {
  if (rawRows.length > MAX_VARIANT_ROWS) {
    return {
      error: "variant_limit_exceeded",
      message: `Tối đa ${MAX_VARIANT_ROWS} phân loại cho mỗi sản phẩm.`,
    };
  }

  const rows = [];
  const seen = new Set();
  const parentSkuKey = normalizeSkuKey(parent.sku);
  const now = new Date().toISOString();

  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i] || {};
    const modelName = String(raw.modelName ?? raw.name ?? raw.title ?? "").trim();
    const sku = String(raw.sku ?? "").trim();
    if (!modelName || !sku) {
      return {
        error: "variant_row_invalid",
        message: `Phân loại dòng ${i + 1}: thiếu Tên phân loại hoặc Mã SKU.`,
      };
    }

    const skuKey = normalizeSkuKey(sku);
    if (skuKey === parentSkuKey) {
      return {
        error: "variant_sku_duplicate",
        message: `Mã SKU "${sku}" trùng với SKU của sản phẩm cha.`,
      };
    }
    if (seen.has(skuKey)) {
      return {
        error: "variant_sku_duplicate",
        message: `Mã SKU "${sku}" bị lặp giữa các phân loại.`,
      };
    }
    seen.add(skuKey);

    rows.push({
      id: `${parent.id}-v${i + 1}`,
      title: `${parent.title} - ${modelName}`,
      modelName,
      parentSku: parent.sku,
      sku,
      barcode: sku,
      stock: toNonNegativeInt(raw.stock),
      importPrice: toNonNegativeInt(raw.importPrice),
      sellingPrice: toNonNegativeInt(raw.sellingPrice),
      unit: parent.unit,
      category: parent.category,
      channels: parent.channels,
      status: parent.status,
      description: "",
      imageUrl: parent.imageUrl,
      lastSynced: now,
    });
  }

  return { rows };
}

/** GET /api/products */
export async function listProducts(req, res) {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  try {
    const diskMode = deps.isProductsDiskMode();
    if (!diskMode && !deps.isMongoReady()) {
      return res.status(503).json({
        success: false,
        products: [],
        error: "mongodb_not_ready",
        message: "MongoDB chưa sẵn sàng — thử lại sau vài giây.",
      });
    }

    const rawPage = Number(req.query?.page);
    const rawSize = Number(req.query?.pageSize ?? req.query?.limit);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const pageSize =
      Number.isFinite(rawSize) && rawSize > 0
        ? Math.min(PRODUCTS_PAGE_SIZE_MAX, Math.floor(rawSize))
        : PRODUCTS_PAGE_SIZE_DEFAULT;
    // Khớp FE: ?search=... hoặc ?keyword=... (hỗ trợ array / khoảng trắng thừa)
    const rawSearch = req.query?.search ?? req.query?.keyword ?? "";
    const search = String(Array.isArray(rawSearch) ? rawSearch[0] : rawSearch)
      .replace(/\s+/g, " ")
      .trim();

    // Có search: $regex trên toàn collection (name/title/sku), rồi mới limit 50 — không lọc local page 1.
    const sortByRaw = String(
      Array.isArray(req.query?.sortBy) ? req.query.sortBy[0] : (req.query?.sortBy ?? ""),
    ).trim();
    const orderRaw = String(
      Array.isArray(req.query?.order) ? req.query.order[0] : (req.query?.order ?? ""),
    )
      .trim()
      .toLowerCase();
    const sortBy = sortByRaw === "stock" || sortByRaw === "sellingPrice" ? sortByRaw : "";
    const order = orderRaw === "asc" || orderRaw === "desc" ? orderRaw : "";
    const listSort = sortBy && order ? { sortBy, order } : null;
    const paged = await deps.withLocalDbTimeout(
      deps.loadProductsPageFromStore(page, pageSize, search, listSort),
      diskMode ? 15_000 : 30_000,
      "products_page_load",
    );

    if (search) {
      console.log("[Products API] GET /api/products search", {
        search,
        page: paged.page,
        total: paged.total,
        hits: Array.isArray(paged.products) ? paged.products.length : 0,
      });
    }

    return res.status(200).json({
      success: true,
      products: paged.products,
      page: paged.page,
      pageSize: paged.pageSize,
      total: paged.total,
      totalPages: paged.totalPages,
      hasMore: paged.hasMore,
      grouped: false,
      source: diskMode ? "disk" : "mongodb",
      storage: diskMode ? deps.getProductsDiskPath() : "mongodb.products",
    });
  } catch (err) {
    console.error("[Products API] GET /api/products failed:", err);
    return res.status(503).json({
      success: false,
      error: "products_unavailable",
      message: err instanceof Error ? err.message : "products_read_error",
    });
  }
}

/** GET /api/products/search */
export async function searchProducts(req, res) {
  const q = String(req.query?.q ?? req.query?.query ?? "")
    .trim()
    .slice(0, 100);
  const requestedLimit = Number(req.query?.limit ?? 30);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(30, Math.max(1, Math.floor(requestedLimit)))
    : 30;
  const mapRow = (p) => ({
    id: p.id,
    sku: p.sku || "",
    name: p.name || p.title || "",
    title: p.title || p.name || "",
    image: p.image || p.avatarUrl || p.imageUrl || "",
    current_stock: p.current_stock ?? p.stock ?? 0,
    stock: p.stock ?? p.current_stock ?? 0,
    last_import_price: p.last_import_price ?? p.importPrice ?? 0,
    importPrice: p.importPrice ?? p.last_import_price ?? 0,
    sellingPrice: Math.max(0, Math.round(Number(p.sellingPrice ?? p.price) || 0)),
    posLastSellingPrice: Math.max(0, Math.round(Number(p.posLastSellingPrice) || 0)),
    posPriceHistory: Array.isArray(p.posPriceHistory)
      ? [...new Set(
          p.posPriceHistory
            .map((n) => Math.max(0, Math.round(Number(n) || 0)))
            .filter((n) => n > 0),
        )].slice(0, 8)
      : [],
    shopeeItemId: p.shopeeItemId || p.shopeeId || undefined,
    shopeeModelId: p.shopeeModelId || undefined,
    status: p.status || "active",
  });

  try {
    let raw = [];
    let source = "mongodb";
    try {
      raw = await deps.searchProductsFromStore(q, limit);
    } catch (mongoErr) {
      console.warn("[Products API] searchProductsFromStore failed:", mongoErr);
      return res.status(503).json({
        success: false,
        error: "products_search_unavailable",
        products: [],
      });
    }

    const products = raw.map(mapRow);
    console.log("[Products API] /api/products/search", {
      q,
      limit,
      total: products.length,
      source,
      sample: products.slice(0, 5).map((p) => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        current_stock: p.current_stock,
        last_import_price: p.last_import_price,
      })),
    });
    return res.json({
      success: true,
      products,
      total: products.length,
      source,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] GET /api/products/search failed:", err);
    return res
      .status(500)
      .json({ success: false, error: message || "search_failed", products: [] });
  }
}

/** POST /api/products/sync-shopee, POST /api/products/:id/sync-shopee */
export async function handleProductSyncShopee(req, res) {
  console.log("Bắt đầu đồng bộ Shopee", req.body);
  try {
    const requestedIds = Array.isArray(req.body?.productIds)
      ? req.body.productIds
      : [req.params?.id || req.body?.id || req.body?.productId];
    const productIds = [
      ...new Set(requestedIds.map((id) => String(id || "").trim()).filter(Boolean)),
    ];
    if (productIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Thiếu product id. Gửi body { id }, { productId } hoặc { productIds: [...] }.",
      });
    }
    const products = await deps.loadProducts();
    const results = [];

    for (const productId of productIds) {
      const row = findProductRowById(products, productId);
      if (!row) {
        results.push({
          productId,
          success: false,
          message: "Không tìm thấy sản phẩm trong kho.",
        });
        continue;
      }
      const shopee = await pushProductStockPriceToShopeeImmediate(row, {
        syncStock: true,
        syncPrice: true,
        shopId: req.body?.shopId,
      });
      if (shopee.skipped || !shopee.ok) {
        results.push({
          productId,
          success: false,
          message:
            shopee.message ||
            (shopee.skipped
              ? "Chưa liên kết Mapping Shopee."
              : "Shopee từ chối đồng bộ tồn/giá"),
        });
        continue;
      }

      row.lastSynced = new Date().toISOString();
      results.push({
        productId,
        success: true,
        message: shopee.message,
      });
    }

    const succeeded = results.filter((result) => result.success);
    if (succeeded.length > 0) {
      await deps.saveProducts(products);
    }
    const failed = results.filter((result) => !result.success);
    if (failed.length > 0) {
      const detail = failed
        .map((result) => `${result.productId}: ${result.message}`)
        .join(" | ");
      return res.status(400).json({
        success: false,
        message: `Shopee báo lỗi: ${detail}`,
        error: `Shopee báo lỗi: ${detail}`,
        shopeeSynced: succeeded.length > 0,
        results,
      });
    }
    return res.status(200).json({
      success: true,
      shopeeSynced: true,
      shopeeMessage: results.map((result) => result.message).join(" | "),
      message: "Đồng bộ thành công",
      results,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] sync-shopee failed:", err);
    return res.status(500).json({
      success: false,
      message: message || "Internal Server Error",
      error: message || "Internal Server Error",
    });
  }
}

function readPositiveShopeeId(raw) {
  const s = String(raw ?? "").trim();
  if (!s || !/^\d+$/.test(s)) return "";
  return s;
}

/** POST /api/products/update-price — chỉ đẩy giá bán lên Shopee (v2.product.update_price), không đụng tồn/nhập hàng. */
export async function updateProductPrice(req, res) {
  try {
    const body = req.body || {};
    const productId = String(body.productId || body.id || body.product_id || "").trim();
    const sellingPrice = Math.max(
      0,
      Math.round(Number(body.sellingPrice ?? body.price ?? body.original_price) || 0),
    );

    if (!productId) {
      return res.status(400).json({
        success: false,
        message: "Thiếu productId.",
        error: "missing_product_id",
      });
    }
    if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) {
      return res.status(400).json({
        success: false,
        message: "Giá bán không hợp lệ.",
        error: "invalid_selling_price",
      });
    }

    const products = await deps.loadProducts();
    const found = findProductRowById(products, productId);
    if (!found) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy sản phẩm trong kho.",
        error: "product_not_found",
      });
    }

    const overlayItemId = readPositiveShopeeId(
      body.item_id ?? body.shopeeItemId ?? body.itemId,
    );
    const overlayModelId = readPositiveShopeeId(
      body.model_id ?? body.shopeeModelId ?? body.modelId,
    );

    const patched = { ...found, sellingPrice };
    if (overlayItemId) {
      patched.shopeeItemId = overlayItemId;
      if (!patched.shopeeId) patched.shopeeId = overlayItemId;
    }
    if (overlayModelId) patched.shopeeModelId = overlayModelId;

    const mapped = await resolveProductWithShopeeMapping(patched);
    if (!mapped) {
      return res.status(400).json({
        success: false,
        shopeeSynced: false,
        message: "Sản phẩm chưa liên kết Shopee (thiếu item_id). Không gọi API sàn.",
        error: "missing_item_id",
      });
    }

    const shopee = await pushProductStockPriceToShopeeImmediate(mapped, {
      syncStock: false,
      syncPrice: true,
      shopId: body.shopId,
    });

    if (shopee.skipped) {
      return res.status(400).json({
        success: false,
        shopeeSynced: false,
        message: shopee.message || "Chưa liên kết Shopee (thiếu item_id). Không gọi API sàn.",
        error: "missing_item_id",
      });
    }
    if (!shopee.ok) {
      return res.status(400).json({
        success: false,
        shopeeSynced: false,
        message: shopee.message || "Shopee từ chối cập nhật giá.",
        error: "shopee_update_price_failed",
      });
    }

    const topIndex = products.findIndex((p) => String(p?.id || "").trim() === productId);
    let savedRow = null;
    if (topIndex !== -1) {
      const merged = deps.mergeProductPatch(products[topIndex], { sellingPrice });
      products[topIndex] = merged;
      savedRow = merged;
      await deps.upsertProductsToStoreAsync([merged]);
    } else {
      let persisted = false;
      for (let i = 0; i < products.length; i++) {
        const children = deps.getProductChildrenList(products[i]);
        const childIdx = children.findIndex((c) => String(c?.id || "").trim() === productId);
        if (childIdx === -1) continue;
        const mergedChild = deps.mergeProductPatch(children[childIdx], { sellingPrice });
        const nextChildren = [...children];
        nextChildren[childIdx] = mergedChild;
        const nextParent = { ...products[i], children: nextChildren };
        products[i] = nextParent;
        savedRow = mergedChild;
        await deps.upsertProductsToStoreAsync([nextParent]);
        persisted = true;
        break;
      }
      if (!persisted) {
        return res.status(200).json({
          success: true,
          shopeeSynced: true,
          sellingPrice,
          productId,
          message: shopee.message || "Đã cập nhật giá lên Shopee (chưa ghi được kho nội bộ).",
        });
      }
    }

    return res.status(200).json({
      success: true,
      shopeeSynced: true,
      sellingPrice: Math.max(0, Math.round(Number(savedRow?.sellingPrice ?? sellingPrice) || 0)),
      productId,
      message: shopee.message || "Đã cập nhật giá lên Shopee.",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] POST /api/products/update-price failed:", err);
    return res.status(500).json({
      success: false,
      message: message || "Internal Server Error",
      error: message || "Internal Server Error",
    });
  }
}

/** POST /api/products */
export async function createProduct(req, res) {
  const body = req.body || {};
  const title = String(body.title || body.name || "").trim();
  const sku = String(body.sku || "").trim();
  if (!title || !sku) {
    return res.status(400).json({
      success: false,
      error: "title_and_sku_required",
      message: "Vui lòng nhập tên sản phẩm và mã SKU.",
    });
  }

  const productId = body.id || `prod-${Date.now()}`;
  const unit = String(body.unit || "").trim() || "cái";
  const channels = Array.isArray(body.channels) ? body.channels : ["shopee"];
  const category = body.category || "Chưa phân loại";
  const status = body.status || "active";
  const imageUrl = body.imageUrl || undefined;

  const rawVariants = pickVariantRowsFromBody(body);
  let variants = [];
  if (rawVariants.length > 0) {
    const normalized = normalizeVariantRows(rawVariants, {
      id: productId,
      title,
      sku,
      unit,
      channels,
      category,
      status,
      imageUrl,
    });
    if (normalized.error) {
      return res.status(400).json({
        success: false,
        error: normalized.error,
        message: normalized.message,
      });
    }
    variants = normalized.rows;
  }

  try {
    const takenSku = await findFirstTakenSku(
      [sku, ...variants.map((v) => v.sku)],
      null,
    );
    if (takenSku) {
      return res.status(400).json({
        success: false,
        error: "sku_duplicate",
        message:
          normalizeSkuKey(takenSku) === normalizeSkuKey(sku)
            ? SKU_DUPLICATE_MESSAGE
            : `Mã SKU "${takenSku}" đã tồn tại cho một sản phẩm khác trong kho!`,
      });
    }
  } catch (dupErr) {
    console.error("[Products API] SKU duplicate check failed:", dupErr?.message || dupErr);
    return res.status(500).json({
      success: false,
      error: "sku_check_failed",
      message: "Không kiểm tra được trùng SKU. Vui lòng thử lại.",
    });
  }

  const hasVariants = variants.length > 0;
  const product = {
    id: productId,
    title,
    sku,
    // Có phân loại: giá/tồn cha chỉ để hiển thị, nguồn thật nằm ở `children`.
    stock: hasVariants
      ? variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0)
      : toNonNegativeInt(body.stock),
    importPrice: hasVariants
      ? Number(variants[0].importPrice) || 0
      : toNonNegativeInt(body.importPrice),
    sellingPrice: hasVariants
      ? Number(variants[0].sellingPrice) || 0
      : toNonNegativeInt(body.sellingPrice),
    unit,
    channels,
    category,
    description: body.description || "",
    imageUrl,
    status,
    shopeeId: body.shopeeId,
    shopeeItemId: body.shopeeItemId,
    shopeeModelId: body.shopeeModelId,
    modelName: body.modelName,
    weight: body.weight != null ? Number(body.weight) : undefined,
    medicine_id:
      body.medicine_id != null && String(body.medicine_id).trim()
        ? String(body.medicine_id).trim()
        : undefined,
    tiktokId: body.tiktokId,
    wooId: body.wooId,
    lastSynced: new Date().toISOString(),
  };
  if (hasVariants) product.children = variants;
  // Thêm một dòng bằng upsert, không đọc-rồi-ghi đè toàn bộ Kho gốc.
  await deps.upsertProductsToStoreAsync([product]);
  if (body.includeInventory === false) {
    // Luồng thêm nhanh chỉ cần sản phẩm vừa ghi; tránh đọc lại toàn bộ kho và danh sách sàn.
    return res.status(201).json({
      success: true,
      ...product,
      product,
    });
  }
  const cache = await deps.loadLocalInventoryCache();
  // b+c) Trả product + inventory từ Local Cache để UI hiển thị ngay, không reload trang tổng.
  return res.status(201).json({
    success: true,
    ...product,
    product,
    localInventory: cache.products,
    cacheUpdatedAt: cache.updatedAt,
  });
}

/** GET /api/local-inventory */
export async function getLocalInventory(_req, res) {
  try {
    await deps.reloadCachesFromDb();
    const cache = await deps.loadLocalInventoryCache();
    return res.status(200).json({
      success: true,
      updatedAt: cache.updatedAt,
      products: cache.products,
      listings: deps.enrichChannelListingsWithMaster(cache.listings, cache.products),
      count: {
        products: cache.products.length,
        listings: cache.listings.length,
      },
      source: deps.isMongoReady() ? "mongodb" : "json_fallback",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || String(error),
    });
  }
}

/** POST /api/local-inventory/refresh */
export async function refreshLocalInventory(_req, res) {
  try {
    const cache = await deps.refreshCache();
    return res.status(200).json({
      success: true,
      updatedAt: cache.updatedAt,
      products: cache.products,
      listingsCount: cache.listings.length,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error?.message || String(error),
    });
  }
}

/** PUT /api/products/replace */
export async function replaceProducts(req, res) {
  const incoming = req.body?.products;
  if (!Array.isArray(incoming)) {
    return res.status(400).json({ error: "products_array_required" });
  }
  await deps.saveProducts(incoming);
  return res.json({ count: incoming.length, products: incoming });
}

/** PATCH /api/products/:id — CHỈ lưu kho nội bộ (Mongo/disk). Không gọi Shopee. */
export async function patchProduct(req, res) {
  try {
    const products = await deps.loadProducts();
    const patch = req.body || {};
    const currentId = String(req.params.id || "").trim();

    // Chặn trùng SKU trước khi ghi DB (loại trừ chính ID đang sửa).
    if (Object.prototype.hasOwnProperty.call(patch, "sku")) {
      const nextSku = String(patch.sku || "").trim();
      if (nextSku) {
        const duplicated = await isSkuTakenByOtherProduct(nextSku, currentId);
        if (duplicated) {
          return res.status(400).json({
            success: false,
            error: "sku_duplicate",
            message: SKU_DUPLICATE_MESSAGE,
          });
        }
      }
    }

    const topIndex = products.findIndex((p) => p.id === req.params.id);
    if (topIndex !== -1) {
      const merged = deps.mergeProductPatch(products[topIndex], patch);
      products[topIndex] = merged;
      await deps.upsertProductsToStoreAsync([merged]);
      return res.json({
        ...merged,
        success: true,
        shopeeSynced: false,
        shopeeMessage: "Đã lưu kho nội bộ (chưa đồng bộ Shopee).",
      });
    }

    // Cập nhật Child SKU nằm trong children
    for (let i = 0; i < products.length; i++) {
      const children = deps.getProductChildrenList(products[i]);
      const childIdx = children.findIndex((c) => c.id === req.params.id);
      if (childIdx === -1) continue;
      const mergedChild = deps.mergeProductPatch(children[childIdx], patch);
      const nextChildren = [...children];
      nextChildren[childIdx] = mergedChild;
      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      products[i] = { ...products[i], children: nextChildren, stock: totalStock };
      await deps.upsertProductsToStoreAsync([products[i]]);
      return res.json({
        ...mergedChild,
        success: true,
        shopeeSynced: false,
        shopeeMessage: "Đã lưu kho nội bộ (chưa đồng bộ Shopee).",
      });
    }

    return res.status(404).json({ success: false, error: "product_not_found" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] PATCH /api/products/:id failed:", err);
    return res.status(500).json({ success: false, error: message || "Internal Server Error" });
  }
}

/**
 * PATCH /api/products/:id/sku
 * CHỈ ghi field sku (và data.sku / sku phân loại). Không đụng ID liên kết Shopee.
 */
export async function patchProductSku(req, res) {
  try {
    const id = String(req.params.id || "").trim();
    const nextSku = String(req.body?.sku ?? "").trim();
    if (!id) {
      return res.status(400).json({
        success: false,
        error: "id_required",
        message: "Thiếu mã sản phẩm.",
      });
    }
    if (!nextSku) {
      return res.status(400).json({
        success: false,
        error: "sku_required",
        message: "SKU không được để trống.",
      });
    }
    if (nextSku.length > 100) {
      return res.status(400).json({
        success: false,
        error: "sku_too_long",
        message: "SKU tối đa 100 ký tự.",
      });
    }

    const duplicated = await isSkuTakenByOtherProduct(nextSku, id);
    if (duplicated) {
      return res.status(400).json({
        success: false,
        error: "sku_duplicate",
        message: SKU_DUPLICATE_MESSAGE,
      });
    }

    const result = await deps.updateProductSkuFieldOnly(id, nextSku);
    if (!result?.found) {
      return res.status(404).json({
        success: false,
        error: "product_not_found",
        message: "Không tìm thấy sản phẩm.",
      });
    }

    return res.json({
      success: true,
      id,
      sku: String(result.sku || nextSku),
      target: result.target || null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] PATCH /api/products/:id/sku failed:", err);
    return res.status(500).json({ success: false, error: message || "Internal Server Error" });
  }
}

/**
 * PATCH /api/products/import-price-by-sku
 * Tìm SP trên TOÀN BỘ kho gốc bằng SKU (không phân trang), rồi cập nhật importPrice.
 */
export async function patchImportPriceBySku(req, res) {
  try {
    const sku = String(req.body?.sku ?? "").trim();
    const importPrice = Math.max(0, Math.round(Number(req.body?.importPrice) || 0));
    if (!sku) {
      return res.status(400).json({
        success: false,
        error: "sku_required",
        message: "Thiếu SKU để cập nhật giá nhập.",
      });
    }

    const skuLower = sku.toLowerCase();
    // loadProducts = toàn bộ Master Inventory — không limit/page.
    const products = await deps.loadProducts();
    const list = Array.isArray(products) ? products : [];

    for (let i = 0; i < list.length; i++) {
      const parent = list[i];
      if (String(parent?.sku || "").trim().toLowerCase() === skuLower) {
        const merged = deps.mergeProductPatch(parent, { importPrice });
        list[i] = merged;
        await deps.upsertProductsToStoreAsync([merged]);
        return res.json({
          ...merged,
          success: true,
          shopeeSynced: false,
          shopeeMessage: "Đã lưu giá nhập theo SKU (kho nội bộ).",
        });
      }

      const children = deps.getProductChildrenList(parent);
      const childIdx = children.findIndex(
        (c) => String(c?.sku || "").trim().toLowerCase() === skuLower,
      );
      if (childIdx === -1) continue;

      const mergedChild = deps.mergeProductPatch(children[childIdx], { importPrice });
      const nextChildren = [...children];
      nextChildren[childIdx] = mergedChild;
      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      const nextParent = { ...parent, children: nextChildren, stock: totalStock };
      list[i] = nextParent;
      await deps.upsertProductsToStoreAsync([nextParent]);
      return res.json({
        ...mergedChild,
        success: true,
        shopeeSynced: false,
        shopeeMessage: "Đã lưu giá nhập theo SKU (kho nội bộ).",
      });
    }

    return res.status(404).json({
      success: false,
      error: "product_not_found",
      message: `Không tìm thấy SP trong kho (SKU: ${sku})`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] PATCH /api/products/import-price-by-sku failed:", err);
    return res.status(500).json({ success: false, error: message || "Internal Server Error" });
  }
}

/**
 * PATCH /api/products/selling-price-by-sku
 * Cập nhật giá bán lẻ kho gốc theo SKU + đồng bộ giá lên Shopee/TikTok.
 * Body: { sku, sellingPrice | retail_price }
 */
export async function patchSellingPriceBySku(req, res) {
  try {
    const sku = String(req.body?.sku ?? "").trim();
    const sellingPrice = Math.max(
      0,
      Math.round(
        Number(
          req.body?.sellingPrice ??
            req.body?.retail_price ??
            req.body?.retailPrice ??
            req.body?.selling_price ??
            req.body?.price,
        ) || 0,
      ),
    );
    if (!sku) {
      return res.status(400).json({
        success: false,
        error: "sku_required",
        message: "Thiếu SKU để cập nhật giá bán.",
      });
    }

    const skuLower = sku.toLowerCase();
    const products = await deps.loadProducts();
    const list = Array.isArray(products) ? products : [];

    let savedRow = null;
    let parentForUpsert = null;

    for (let i = 0; i < list.length; i++) {
      const parent = list[i];
      if (String(parent?.sku || "").trim().toLowerCase() === skuLower) {
        const merged = deps.mergeProductPatch(parent, { sellingPrice });
        list[i] = merged;
        savedRow = merged;
        parentForUpsert = merged;
        break;
      }

      const children = deps.getProductChildrenList(parent);
      const childIdx = children.findIndex(
        (c) => String(c?.sku || "").trim().toLowerCase() === skuLower,
      );
      if (childIdx === -1) continue;

      const linkedChild =
        typeof deps.inheritShopeeLinkFromParent === "function"
          ? deps.inheritShopeeLinkFromParent(children[childIdx], parent)
          : children[childIdx];
      const mergedChild = deps.mergeProductPatch(linkedChild, { sellingPrice });
      const nextChildren = [...children];
      nextChildren[childIdx] = mergedChild;
      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      const nextParent = { ...parent, children: nextChildren, stock: totalStock };
      list[i] = nextParent;
      savedRow = mergedChild;
      parentForUpsert = nextParent;
      break;
    }

    if (!savedRow || !parentForUpsert) {
      return res.status(404).json({
        success: false,
        error: "product_not_found",
        message: `Không tìm thấy SP trong kho (SKU: ${sku})`,
      });
    }

    await deps.upsertProductsToStoreAsync([parentForUpsert]);

    // Đồng bộ sàn — delay nhẹ chống rate limit khi gọi nhiều kênh.
    let shopeeSynced = false;
    let tiktokSynced = false;
    const syncNotes = [];

    if (sellingPrice > 0) {
      try {
        const mapped =
          (await resolveProductWithShopeeMapping(savedRow)) || savedRow;
        const shopee = await pushProductStockPriceToShopeeImmediate(mapped, {
          syncStock: false,
          syncPrice: true,
        });
        shopeeSynced = Boolean(shopee?.ok && !shopee?.skipped);
        if (shopee?.skipped) {
          syncNotes.push(shopee.message || "Shopee: bỏ qua (chưa mapping).");
        } else if (shopee?.ok) {
          syncNotes.push(shopee.message || "Shopee: OK");
        } else {
          syncNotes.push(shopee?.message || "Shopee: thất bại");
        }
      } catch (shopeeErr) {
        syncNotes.push(
          `Shopee: ${shopeeErr instanceof Error ? shopeeErr.message : String(shopeeErr)}`,
        );
      }

      await new Promise((r) => setTimeout(r, 250));

      try {
        const tiktokLines = await deps.syncProductToTikTok(savedRow);
        const lines = Array.isArray(tiktokLines) ? tiktokLines : [];
        const priceLines = lines.filter(
          (l) => !l?.action || String(l.action).includes("price") || l.action === "sync",
        );
        const relevant = priceLines.length > 0 ? priceLines : lines;
        tiktokSynced = relevant.some((l) => l?.success);
        if (relevant.length === 0) {
          syncNotes.push("TikTok: không có kết quả đồng bộ.");
        } else {
          syncNotes.push(
            ...relevant
              .slice(0, 3)
              .map(
                (l) =>
                  `TikTok: ${l?.success ? "OK" : "FAIL"}${l?.message ? ` — ${l.message}` : ""}`,
              ),
          );
        }
      } catch (tiktokErr) {
        syncNotes.push(
          `TikTok: ${tiktokErr instanceof Error ? tiktokErr.message : String(tiktokErr)}`,
        );
      }
    } else {
      syncNotes.push("Giá bán = 0 — đã lưu kho, bỏ qua đẩy sàn.");
    }

    const savedPrice = Math.max(
      0,
      Math.round(Number(savedRow?.sellingPrice ?? sellingPrice) || 0),
    );

    return res.json({
      ...savedRow,
      success: true,
      id: savedRow.id,
      sku: savedRow.sku || sku,
      sellingPrice: savedPrice,
      selling_price: savedPrice,
      retail_price: savedPrice,
      retailPrice: savedPrice,
      shopeeSynced,
      tiktokSynced,
      message: "Đã cập nhật giá bán và đồng bộ lên sàn",
      syncNotes,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] PATCH /api/products/selling-price-by-sku failed:", err);
    return res.status(500).json({ success: false, error: message || "Internal Server Error" });
  }
}

/**
 * POST /api/products/bulk-import-price
 * Đồng bộ giá nhập hàng loạt theo SKU — 1 lần load + 1 lần bulkWrite (upsertProducts).
 * Payload: [{ sku, import_price }] (alias importPrice).
 */
export async function bulkImportPrice(req, res) {
  try {
    const raw = Array.isArray(req.body) ? req.body : req.body?.items;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Payload phải là mảng [{ sku, import_price }].",
      });
    }

    const MAX_ROWS = 20000;
    if (raw.length > MAX_ROWS) {
      return res.status(400).json({
        success: false,
        message: `Tối đa ${MAX_ROWS} dòng mỗi lần import.`,
      });
    }

    /** @type {Map<string, number>} skuLower -> importPrice */
    const priceBySku = new Map();
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i];
      if (!row || typeof row !== "object") continue;
      const sku = String(row.sku ?? "").trim();
      if (!sku) continue;
      const rawPrice = row.import_price ?? row.importPrice;
      if (rawPrice === "" || rawPrice == null) continue;
      const parsed = Number(rawPrice);
      if (!Number.isFinite(parsed)) continue;
      const price = Math.max(0, Math.round(parsed));
      const key = sku.toLowerCase();
      priceBySku.set(key, price);
      // Nghỉ nhẹ mỗi 2000 dòng để tránh block event loop khi file rất lớn.
      if (i > 0 && i % 2000 === 0) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    if (priceBySku.size === 0) {
      return res.status(400).json({
        success: false,
        message: "Không có dòng hợp lệ (thiếu sku hoặc giá nhập).",
      });
    }

    const products = await deps.loadProducts();
    const list = Array.isArray(products) ? products : [];
    /** @type {Set<string>} */
    const matchedKeys = new Set();
    const dirty = [];

    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const hasChildrenArr = Array.isArray(p?.children) && p.children.length > 0;
      const hasModelsArr = Array.isArray(p?.children_models) && p.children_models.length > 0;
      const childKey = hasChildrenArr ? "children" : hasModelsArr ? "children_models" : null;
      const children = childKey ? p[childKey] : [];

      if (childKey && children.length > 0) {
        let changed = false;
        const nextChildren = children.map((c) => {
          const key = String(c?.sku || "")
            .trim()
            .toLowerCase();
          if (!key || !priceBySku.has(key)) return c;
          matchedKeys.add(key);
          changed = true;
          return deps.mergeProductPatch(c, { importPrice: priceBySku.get(key) });
        });
        if (!changed) continue;
        const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
        dirty.push({ ...p, [childKey]: nextChildren, stock: totalStock });
        continue;
      }

      const key = String(p?.sku || "")
        .trim()
        .toLowerCase();
      if (!key || !priceBySku.has(key)) continue;
      matchedKeys.add(key);
      dirty.push(deps.mergeProductPatch(p, { importPrice: priceBySku.get(key) }));

      if (dirty.length > 0 && dirty.length % 500 === 0) {
        await new Promise((r) => setTimeout(r, 5));
      }
    }

    if (dirty.length > 0) {
      // upsertProductsToStoreAsync → ProductModel.bulkWrite (updateOne theo _id).
      await deps.upsertProductsToStoreAsync(dirty);
    }

    const updatedCount = matchedKeys.size;
    const notFoundCount = Math.max(0, priceBySku.size - updatedCount);

    console.log(
      `[Bulk Import Price] updated=${updatedCount} notFound=${notFoundCount} dirtyDocs=${dirty.length}`,
    );

    return res.json({
      success: true,
      updatedCount,
      notFoundCount,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[Products API] POST /api/products/bulk-import-price failed:", err);
    return res.status(500).json({
      success: false,
      error: message || "Internal Server Error",
      updatedCount: 0,
      notFoundCount: 0,
    });
  }
}

/** POST /api/products/inventory-balance */
export async function inventoryBalance(req, res) {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Chưa có dòng tồn kho nào để cân bằng." });
    }

    const preferredShopId = String(req.body?.shopId || "").trim() || undefined;

    const skuStockMap = new Map();
    for (const item of items) {
      const sku = String(item?.sku || "").trim();
      if (!sku) continue;
      const rawStock = item?.actual_stock;
      if (rawStock === "" || rawStock == null) continue;
      const parsed = Number(rawStock);
      if (!Number.isFinite(parsed)) continue;
      const actual = Math.max(0, Math.round(parsed));
      skuStockMap.set(sku, actual);
    }

    if (skuStockMap.size === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Dữ liệu cân bằng kho không hợp lệ." });
    }

    const products = await deps.loadProducts();
    let updatedCount = 0;
    const next = products.map((p) => {
      const children = deps.getProductChildrenList(p);
      if (children.length > 0) {
        let changed = false;
        const nextChildren = children.map((c) => {
          const sku = String(c.sku || "").trim();
          if (!skuStockMap.has(sku)) return c;
          updatedCount++;
          changed = true;
          return deps.mergeProductPatch(c, { stock: skuStockMap.get(sku) });
        });
        if (!changed) return p;
        const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
        return { ...p, children: nextChildren, stock: totalStock };
      }
      const sku = String(p.sku || "").trim();
      if (!skuStockMap.has(sku)) return p;
      updatedCount++;
      return deps.mergeProductPatch(p, { stock: skuStockMap.get(sku) });
    });

    if (updatedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy SKU nào trong kho gốc để cập nhật." });
    }

    const updatedProducts = deps
      .flattenProductsForStockSync(next)
      .filter((p) => skuStockMap.has(String(p.sku || "").trim()));

    await deps.upsertProductsToStoreAsync(
      next.filter((product, index) => product !== products[index]),
    );
    console.log(`[Inventory Balance] Cập nhật kho gốc ${updatedCount} SKU`);

    // Đồng bộ Shopee đồng bộ (trả lỗi thật) — chỉ SKU đã Mapping / có item_id.
    const pushResult = await deps.pushStockUpdatesToShopee(updatedProducts, preferredShopId);

    const parts = [];
    parts.push("kho gốc đã cập nhật");
    if (pushResult.pushed > 0) {
      parts.push(`đã đẩy tồn ${pushResult.pushed} SKU lên Shopee`);
    } else if (pushResult.errors.length === 0 && pushResult.warnings.length === 0) {
      parts.push("không có SKU Mapping Shopee để đồng bộ (hoặc chưa liên kết)");
    }

    const msg = `Cân bằng kho thành công (${parts.join(", ")}).`;
    console.log(`[Inventory Balance] ${msg}`);

    if (pushResult.errors.length > 0) {
      return res.status(200).json({
        success: true,
        message: msg,
        shopeeQueued: 0,
        shopeePushed: pushResult.pushed,
        shopeeErrors: pushResult.errors,
        shopeeWarnings: pushResult.warnings,
        staleSkus: pushResult.staleSkus,
      });
    }

    return res.status(200).json({
      success: true,
      message: msg,
      shopeeQueued: 0,
      shopeePushed: pushResult.pushed,
      shopeeErrors: [],
      shopeeWarnings: pushResult.warnings,
      staleSkus: pushResult.staleSkus,
    });
  } catch (err) {
    console.error("[Inventory Balance] Exception:", err);
    return deps.sendApiErrorJson(res, err, 500);
  }
}

/** POST /api/sync-stock */
export async function syncStock(req, res) {
  try {
    // Đồng bộ 1 CHIỀU: Kho gốc (Master) → Sàn. Không kéo tồn từ Sàn đè Kho gốc.
    const products = await deps.loadProducts();
    const requestedShopId = req.body?.shopId;
    const shopIds =
      typeof deps.resolveShopeeShopIdsForSync === "function"
        ? deps.resolveShopeeShopIdsForSync(requestedShopId)
        : (() => {
            const one = deps.resolveShopeeTokenShopId(requestedShopId);
            return one ? [one] : [];
          })();
    const warnings = [];

    if (!deps.isShopeeConfigValid()) {
      return res.status(400).json({
        success: false,
        message: "Shopee: cấu hình Partner chưa hợp lệ.",
      });
    }
    if (!shopIds.length) {
      const msg = deps.getShopeeUnauthorizedShopMessage();
      console.error(`[Sync Stock] ${msg}`);
      return res.status(400).json({
        success: false,
        message: msg,
        error: msg,
      });
    }

    console.log(`[Sync Stock] Multi-shop đẩy tồn shops=[${shopIds.join(", ")}]`);

    // Không truyền shop cụ thể → pushStockUpdatesToShopee tự loop tất cả shop đã ủy quyền
    const shopeeResult = await deps.pushStockUpdatesToShopee(
      products,
      requestedShopId || undefined,
    );
    if (shopeeResult.warnings?.length) warnings.push(...shopeeResult.warnings);
    if (!shopeeResult.ok && shopeeResult.errors.length > 0) {
      const onlyStale = shopeeResult.errors.every((e) => deps.isStaleShopeeItemErrorText(e));
      if (!onlyStale) {
        const detailMsg = shopeeResult.errors.join(" | ");
        return res.status(400).json({
          success: false,
          message: `Đẩy tồn Kho gốc → Shopee thất bại: ${detailMsg}`,
          error: detailMsg,
          shopeeErrors: shopeeResult.errors,
          shopeeWarnings: warnings,
        });
      }
      warnings.push(...shopeeResult.errors);
    }

    const message =
      shopeeResult.pushed > 0
        ? `Đã đẩy ${shopeeResult.pushed} SKU từ Kho gốc lên Shopee (đồng bộ 1 chiều).`
        : "Không có SKU nào cần đẩy lên Shopee (đã khớp hoặc chưa liên kết).";

    return res.json({
      success: true,
      message,
      direction: "warehouse_to_channel",
      shopee: {
        pushed: shopeeResult.pushed,
        staleSkus: shopeeResult.staleSkus,
        warnings,
      },
      tiktok: { updated: 0, message: "TikTok Shop API chưa được tích hợp trên server." },
      warnings,
      products: await deps.loadProducts(),
    });
  } catch (err) {
    console.error("[Sync Stock]", err);
    return deps.sendApiErrorJson(res, err, 500);
  }
}

/** POST /api/products/bulk-save */
export async function bulkSaveProducts(req, res) {
  const updates = req.body?.updates;
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: "updates_required" });
  }
  const patchMap = new Map();
  for (const u of updates) {
    if (u?.id) patchMap.set(String(u.id), u);
  }
  const products = await deps.loadProducts();
  const beforeFlat = deps.flattenProductsForStockSync(products);
  let updatedCount = 0;
  const changedRows = [];
  const next = products.map((p) => {
    const patch = patchMap.get(String(p.id));
    if (patch) {
      updatedCount++;
      patchMap.delete(String(p.id));
      const merged = deps.mergeProductPatch(p, patch);
      const before = beforeFlat.find((b) => String(b.id) === String(p.id));
      const changes = detectStockPriceChanges(before || p, merged);
      if (changes.stock || changes.price) changedRows.push(merged);
      return merged;
    }

    const children = deps.getProductChildrenList(p);
    if (children.length === 0) return p;

    let childChanged = false;
    const nextChildren = children.map((c) => {
      const childPatch = patchMap.get(String(c.id));
      if (!childPatch) return c;
      updatedCount++;
      patchMap.delete(String(c.id));
      childChanged = true;
      const mergedChild = deps.mergeProductPatch(c, childPatch);
      const beforeChild = beforeFlat.find((b) => String(b.id) === String(c.id));
      const changes = detectStockPriceChanges(beforeChild || c, mergedChild);
      if (changes.stock || changes.price) changedRows.push(mergedChild);
      return mergedChild;
    });
    if (!childChanged) return p;

    const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
    return { ...p, children: nextChildren, stock: totalStock };
  });
  await deps.upsertProductsToStoreAsync(
    next.filter((product, index) => product !== products[index]),
  );
  if (changedRows.length > 0) {
    const anyStock = changedRows.some((row) => {
      const before = beforeFlat.find((b) => String(b.id) === String(row.id));
      return detectStockPriceChanges(before || {}, row).stock;
    });
    const anyPrice = changedRows.some((row) => {
      const before = beforeFlat.find((b) => String(b.id) === String(row.id));
      return detectStockPriceChanges(before || {}, row).price;
    });
    await enqueueShopeeStockPriceSync(changedRows, { syncStock: anyStock, syncPrice: anyPrice });
  }
  return res.json({ updated: updatedCount, products: next });
}

export async function listInventorySkuDuplicates(req, res) {
  res.set("Cache-Control", "no-store");
  const requestedPage = Number(req.query?.page ?? 1);
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1) {
    return res.status(400).json({ message: "Số trang SKU trùng không hợp lệ." });
  }
  try {
    const rows = await deps.withLocalDbTimeout(deps.loadInventorySkuScanRows(DUPLICATE_SCAN_LIMIT), 6_000, "inventory_sku_duplicates");
    const groups = findInventorySkuDuplicates(rows);
    if (groups) return res.json({ success: true, ...paginateInventorySkuDuplicates(groups, requestedPage) });
  } catch (err) {
    if (err?.code !== "INVENTORY_SCAN_LIMIT") {
      console.error("[Products] Duplicate scan failed", { code: err?.code });
      return res.status(503).json({ message: "Không thể quét đủ SKU trong Kho gốc. Vui lòng thử lại." });
    }
  }
  return res.status(422).json({ message: "Chưa thể quét hết Kho gốc trong giới hạn an toàn. Đây là giới hạn quét dữ liệu, không phải giới hạn số kết quả SKU trùng." });
}

/** POST /api/products/duplicates/cleanup — giữ child trong parent, xóa standalone. */
export async function cleanupInventorySkuDuplicates(req, res) {
  const requestedSku = typeof req.body?.sku === "string" ? req.body.sku.trim() : "";
  if (!requestedSku || requestedSku.length > 256) {
    return res.status(400).json({ message: "SKU cần dọn không hợp lệ." });
  }
  try {
    const backupFile = await deps.backupInventoryBeforeDestructiveAction(`inventory-duplicate-${requestedSku}`);
    const result = await deps.mutateInventorySkuDuplicatesInStore(requestedSku, (rows, sku) =>
      planInventorySkuDuplicateCleanup(rows, sku));
    if (result.status === 422) return res.status(422).json({ message: "Chưa thể xác định đầy đủ nhóm SKU để dọn. Không xóa bản ghi nào." });
    if (result.status === 409) return res.status(409).json({ message: "Dữ liệu SKU đã thay đổi. Không xóa bản ghi nào; hãy quét lại." });
    if (result.status === 503) return res.status(503).json({ message: "Chưa xác nhận được kết quả dọn SKU. Hãy tải lại Kho gốc." });
    deps.writeInventoryAudit("inventory_duplicate_cleanup", { sku: requestedSku, deleted: result.deleted, skipped: result.skipped });
    return res.json({ success: true, sku: requestedSku, deleted: result.deleted, deletedCount: result.deleted.length, skipped: result.skipped });
  } catch (err) {
    console.error("[Products] Duplicate cleanup failed", { code: err?.code });
    return res.status(500).json({ error: "duplicate_cleanup_failed", message: "Không thể dọn SKU trùng. Không xác nhận được thay đổi." });
  }
}

export async function cleanupInventorySkuDuplicatesBulk(req, res) {
  res.set("Cache-Control", "no-store");
  if (req.user?.role !== "admin") return res.status(403).json({ message: "Chỉ quản trị viên được dọn SKU toàn kho." });
  if (!deps.isProductsDiskMode()) return res.status(409).json({ message: "Dọn toàn kho chưa hỗ trợ Kho gốc lưu trên MongoDB." });
  const revision = req.body?.revision;
  const scope = req.body?.scope;
  if (scope !== undefined && !['shopee-standalone-with-parent', 'all-standalone-duplicates'].includes(scope)) {
    return res.status(400).json({ message: "Phạm vi dọn SKU không hợp lệ." });
  }
  if (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) {
    return res.status(400).json({ message: "Mã xem trước không hợp lệ." });
  }
  if (revision && !deps.isBulkInventoryCleanupEnabled()) {
    return res.status(409).json({ message: "Chỉ được xóa trong cửa sổ bảo trì Kho gốc." });
  }
  try {
    const { status, ...summary } = await deps.cleanupBulkInventoryOnDisk(revision ?? null, scope);
    if (status === 422) return res.status(422).json({ message: "Vượt giới hạn quét an toàn. Không xóa bản ghi nào." });
    if (status === 409) return res.status(409).json({ message: "Dữ liệu kho đã thay đổi. Hãy xem trước lại." });
    if (status !== 200) throw new Error("inventory_cleanup_unconfirmed");
    return res.json({ success: true, canApply: deps.isBulkInventoryCleanupEnabled(), ...summary });
  } catch (err) {
    console.error("[Products] Bulk duplicate cleanup failed", { code: err?.code });
    return res.status(503).json({ message: "Không xác nhận được kết quả dọn toàn kho. Hãy tải lại Kho gốc trước khi thử lại." });
  }
}

export async function cleanupInventorySkuSelection(req, res) {
  res.set('Cache-Control', 'no-store');
  const actor = req.user?.username;
  if (req.user?.role !== 'admin' || typeof actor !== 'string' || !actor) {
    return res.status(403).json({ message: 'Chỉ quản trị viên được xóa theo lựa chọn.' });
  }
  if (!deps.isProductsDiskMode()) return res.status(409).json({ message: 'Xóa theo lựa chọn chỉ hỗ trợ Kho gốc lưu tệp.' });
  const { action, targets, revision } = req.body ?? {};
  const validText = (value) => typeof value === 'string' && value.trim() && value.length <= 256;
  if (!['suggest', 'preview', 'apply'].includes(action) || (action !== 'suggest' && (
    !Array.isArray(targets) || !targets.length || targets.length > INVENTORY_DUPLICATE_SELECTION_LIMIT ||
    targets.some((row) => !validText(row?.id) || !validText(row?.sku) || (row.parentId !== null && !validText(row.parentId)))
  )) || (action === 'apply' && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)))) {
    return res.status(400).json({ message: 'Danh sách dòng chọn hoặc mã xem trước không hợp lệ.' });
  }
  // Luồng này chỉ xóa đúng các dòng người dùng đã chọn và xác nhận trong preview.
  const canApply = true;
  try {
    const selection = action === 'suggest' ? null : targets.map(({ id, parentId, sku }) => ({ id: id.trim(), parentId: parentId?.trim() ?? null, sku: sku.trim() }));
    const { status, ...result } = await deps.cleanupInventorySelectionOnDisk(selection, action === 'apply' ? revision : null, actor);
    if (status === 409) return res.status(409).json({ message: result.message ?? 'Dữ liệu đã thay đổi. Hãy xem trước lại.' });
    if (status === 422) return res.status(422).json({ message: 'Vượt giới hạn an toàn. Không xóa dòng nào.' });
    if (status !== 200) throw new Error('inventory_cleanup_selection_unconfirmed');
    return res.json({ success: true, canApply, ...result });
  } catch (err) {
    console.error('[Products] Selected SKU cleanup failed', { code: err?.code });
    return res.status(503).json({ message: 'Không xác nhận được kết quả. Hãy tải lại Kho gốc trước khi thử lại.' });
  }
}

/** DELETE /api/products/:id */
export async function deleteProduct(req, res) {
  const id = String(req.params.id ?? "").trim();
  const { parentId, expectedSku, removesParent, variantCount } = req.body ?? {};
  if (!id || id.length > 256 ||
      (parentId !== undefined && parentId !== null && (typeof parentId !== "string" || !parentId.trim() || parentId.length > 256)) ||
      (expectedSku !== undefined && typeof expectedSku !== "string") ||
      (removesParent !== undefined && typeof removesParent !== "boolean") ||
      (variantCount !== undefined && (!Number.isSafeInteger(variantCount) || variantCount < 0))) {
    return res.status(400).json({ message: "Định danh bản ghi không hợp lệ." });
  }
  try {
    const status = await deps.mutateInventoryRowInStore(id, (rows) =>
      planInventoryRowDelete(rows, { id, parentId, expectedSku, removesParent, variantCount }));
    if (status === 404) return res.status(404).json({ error: "product_not_found", message: "Không tìm thấy bản ghi trong Kho gốc." });
    if (status === 503) return res.status(503).json({ message: "Bản ghi vẫn xuất hiện khi đọc lại Kho gốc. Vui lòng tải lại để kiểm tra trước khi xóa lần nữa." });
    if (status !== 200) return res.status(409).json({ message: "Bản ghi đã thay đổi hoặc trùng định danh nội bộ. Không xóa bản ghi nào." });
    return res.json({ deleted: id, success: true });
  } catch (err) {
    console.error("[Products] DELETE failed", { code: err?.code });
    return res.status(500).json({ error: "delete_failed", message: "Không xác nhận được kết quả xóa. Vui lòng tải lại Kho gốc." });
  }
}

/** POST /api/products/clear-all */
export async function clearAllProducts(req, res) {
  if (req.body?.confirmation !== "CLEAR_INVENTORY") {
    return res.status(400).json({ success: false, error: "explicit_confirmation_required" });
  }
  const backupFile = await deps.backupInventoryBeforeDestructiveAction("products-clear");
  await deps.saveProducts([]);
  deps.writeInventoryAudit("products_cleared", {
    requestedBy: req.user?.username || null,
    backupFile,
  });
  return res.json({ success: true, cleared: true, backupFile, products: [] });
}

/** DELETE+POST /api/inventory/clear-all */
export async function handleInventoryClearAll(req, res) {
  try {
    if (req.body?.confirmation !== "CLEAR_INVENTORY") {
      return res.status(400).json({
        success: false,
        error: "explicit_confirmation_required",
        message: "Xóa kho yêu cầu confirmation: CLEAR_INVENTORY.",
      });
    }
    const backupFile = await deps.backupInventoryBeforeDestructiveAction("inventory-clear");
    // 1) Xóa Kho Gốc trước (disk hoặc mongo) — không phụ thuộc Atlas quota.
    await deps.saveProducts([]);
    let listingsCleared = false;
    let listingsError = null;
    try {
      await deps.writeChannelListingsDb([]);
      listingsCleared = true;
    } catch (listErr) {
      listingsError = listErr?.message || String(listErr);
      console.warn("[Inventory] clear listings failed (Atlas?):", listingsError);
    }
    try {
      deps.writeProductListingsDb([]);
    } catch {
      /* optional */
    }
    try {
      await deps.refreshCache();
    } catch (cacheErr) {
      console.warn("[Inventory] refreshCache after clear:", cacheErr?.message || cacheErr);
    }
    deps.writeInventoryAudit("inventory_cleared", {
      requestedBy: req.user?.username || null,
      backupFile,
      productsCleared: true,
      listingsCleared,
      listingsError,
      storage: deps.isProductsDiskMode() ? "disk" : "mongo",
    });
    console.log(
      `[Inventory] Đã xóa Kho gốc (products=${deps.isProductsDiskMode() ? "disk" : "mongo"}) listingsCleared=${listingsCleared}.`,
    );
    return res.status(200).json({
      success: true,
      message: listingsCleared
        ? "Đã xóa toàn bộ Kho gốc và dữ liệu Liên kết (Mapping)."
        : `Đã xóa Kho gốc. Mapping chưa xóa được (Mongo đầy/lỗi): ${listingsError || "unknown"}`,
      backupFile,
      cleared: true,
      productsCleared: true,
      listingsCleared,
      listingsError,
      products: [],
      channelListings: listingsCleared ? [] : undefined,
    });
  } catch (error) {
    const errObj = error instanceof Error ? error : new Error(String(error));
    console.error("[Inventory] clear-all failed:", errObj);
    return res.status(500).json({
      success: false,
      message: errObj.message,
      error: errObj.toString(),
    });
  }
}

/** POST /api/products/bulk-update-prices — FE gửi giá đã tính sẵn, cập nhật DB + đồng bộ Shopee */
export async function bulkUpdatePrices(req, res) {
  try {
    const raw = req.body?.updates ?? req.body?.items ?? [];
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({
        success: false,
        error: "updates_required",
        message: "Thiếu danh sách cập nhật giá.",
      });
    }

    const priceUpdates = [];
    for (const item of raw) {
      const id = String(item?.id ?? item?.sku ?? item?.productId ?? "").trim();
      const sellingPrice = Math.max(
        0,
        Math.round(
          Number(item?.new_price ?? item?.newPrice ?? item?.sellingPrice ?? item?.price) || 0,
        ),
      );
      if (!id || sellingPrice <= 0) continue;
      priceUpdates.push({ id, sellingPrice });
    }

    if (priceUpdates.length === 0) {
      return res.status(400).json({
        success: false,
        error: "invalid_updates",
        message: "Không có bản ghi giá hợp lệ trong payload.",
      });
    }

    const products = await deps.loadProducts();
    const beforeFlat = deps.flattenProductsForStockSync(products);
    let updatedCount = 0;
    const changedRows = [];
    const patchMap = new Map(priceUpdates.map((u) => [u.id, u.sellingPrice]));

    const next = products.map((p) => {
      const directPrice = patchMap.get(String(p.id));
      if (directPrice !== undefined) {
        updatedCount++;
        patchMap.delete(String(p.id));
        const merged = deps.mergeProductPatch(p, { sellingPrice: directPrice });
        const before = beforeFlat.find((b) => String(b.id) === String(p.id));
        const changes = detectStockPriceChanges(before || p, merged);
        if (changes.price) changedRows.push(merged);
        return merged;
      }

      const children = deps.getProductChildrenList(p);
      if (children.length === 0) return p;

      let childChanged = false;
      const nextChildren = children.map((c) => {
        const childPrice = patchMap.get(String(c.id));
        if (childPrice === undefined) return c;
        updatedCount++;
        patchMap.delete(String(c.id));
        childChanged = true;
        const mergedChild = deps.mergeProductPatch(c, { sellingPrice: childPrice });
        const beforeChild = beforeFlat.find((b) => String(b.id) === String(c.id));
        const changes = detectStockPriceChanges(beforeChild || c, mergedChild);
        if (changes.price) changedRows.push(mergedChild);
        return mergedChild;
      });
      if (!childChanged) return p;

      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      return { ...p, children: nextChildren, stock: totalStock };
    });

    const parentsToUpsert = next.filter((product, index) => product !== products[index]);
    for (const parent of parentsToUpsert) {
      await deps.upsertProductsToStoreAsync([parent]);
      await new Promise((r) => setTimeout(r, 30));
    }

    if (changedRows.length > 0) {
      await enqueueShopeeStockPriceSync(changedRows, { syncStock: false, syncPrice: true });
    }

    return res.json({
      success: true,
      updated: updatedCount,
      products: next,
      message: `Đã cập nhật giá cho ${updatedCount} sản phẩm và đồng bộ Shopee.`,
    });
  } catch (err) {
    console.error("[Products API] POST /api/products/bulk-update-prices failed:", err);
    const message = err instanceof Error ? err.message : String(err);
    return res.status(500).json({
      success: false,
      error: "bulk_update_prices_failed",
      message: message || "Cập nhật giá hàng loạt thất bại.",
    });
  }
}

/** POST /api/products/bulk-update */
export async function bulkUpdateProducts(req, res) {
  const { productIds, stock, price } = req.body || {};
  if (!Array.isArray(productIds) || productIds.length === 0) {
    return res.status(400).json({ error: "productIds_required" });
  }
  if (!stock && !price) {
    return res.status(400).json({ error: "stock_or_price_required" });
  }
  const idSet = new Set(productIds.map(String));
  const products = await deps.loadProducts();
  let updatedCount = 0;
  const changedRows = [];
  const next = products.map((p) => {
    const children = deps.getProductChildrenList(p);
    if (children.length > 0) {
      let changed = false;
      const nextChildren = children.map((c) => {
        if (!idSet.has(c.id)) return c;
        updatedCount++;
        changed = true;
        const merged = deps.applyBulkProductUpdate(c, { stock, price });
        changedRows.push(merged);
        return merged;
      });
      if (!changed && !idSet.has(p.id)) return p;
      if (idSet.has(p.id)) {
        updatedCount++;
        const parentPatched = deps.applyBulkProductUpdate(p, { stock, price });
        changedRows.push(parentPatched);
        const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
        return { ...parentPatched, children: nextChildren, stock: totalStock };
      }
      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      return { ...p, children: nextChildren, stock: totalStock };
    }
    if (!idSet.has(p.id)) return p;
    updatedCount++;
    const merged = deps.applyBulkProductUpdate(p, { stock, price });
    changedRows.push(merged);
    return merged;
  });
  await deps.saveProducts(next);
  if (changedRows.length > 0) {
    await enqueueShopeeStockPriceSync(changedRows, {
      syncStock: !!stock,
      syncPrice: !!price,
    });
  }
  return res.json({ updated: updatedCount, products: next });
}

/** POST /api/products/bulk-channel-sync */
export async function bulkChannelSync(req, res) {
  try {
    const { productIds, channels, shopId, shops } = req.body || {};
    if (!Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: "productIds_required" });
    }

    const channelList =
      Array.isArray(channels) && channels.length ? channels : ["shopee"];

    const idSet = new Set(productIds.map(String));
    let catalog = [];
    try {
      catalog = await deps.loadProductsByIdsFromStore([...idSet]);
    } catch (idErr) {
      console.warn("[Bulk Channel Sync] loadProductsByIdsFromStore:", idErr?.message || idErr);
      catalog = [];
    }
    const products = deps
      .flattenProductsForStockSync(catalog)
      .filter((p) => idSet.has(p.id));
    if (products.length === 0) {
      return res.status(404).json({ error: "Không tìm thấy sản phẩm nào trong kho." });
    }

    const shopList = Array.isArray(shops) ? shops : [];
    const wooShop = shopList.find((s) => s.platform === "woocommerce" && s.connected !== false);
    const tiktokShop = shopList.find((s) => s.platform === "tiktok" && s.connected !== false);

    const requestedShopeeShop =
      shopId || shopList.find((s) => s.platform === "shopee")?.shopId || "";
    const shopeeShopIds =
      typeof deps.resolveShopeeShopIdsForSync === "function"
        ? deps.resolveShopeeShopIdsForSync(requestedShopeeShop)
        : (() => {
            const one = deps.resolveShopeeTokenShopId(requestedShopeeShop);
            return one ? [one] : [];
          })();

    /** @type {Map<string, string>} */
    const shopeeTokensByShop = new Map();
    if (channelList.includes("shopee")) {
      if (!shopeeShopIds.length) {
        const authMsg = deps.getShopeeUnauthorizedShopMessage();
        console.error(`[Bulk Channel Sync] ${authMsg}`);
        return res.status(400).json({
          error: authMsg,
          logs: products.flatMap((p) => [
            {
              productId: p.id,
              sku: p.sku,
              channel: "shopee",
              action: "auth",
              success: false,
              message: authMsg,
            },
          ]),
        });
      }
      for (const sid of shopeeShopIds) {
        const token = await deps.getValidShopeeAccessToken(sid);
        if (token) {
          shopeeTokensByShop.set(sid, token);
          console.log(`[Bulk Channel Sync] Token OK shop_id=${sid}`);
        } else {
          console.error(`[Bulk Channel Sync] Token FAIL shop_id=${sid}`);
        }
      }
      if (shopeeTokensByShop.size === 0) {
        return res.status(400).json({
          error: `Chưa có access_token hợp lệ cho các shop: [${shopeeShopIds.join(", ")}].`,
          logs: products.flatMap((p) => [
            {
              productId: p.id,
              sku: p.sku,
              channel: "shopee",
              action: "auth",
              success: false,
              message: `Chưa có access_token hợp lệ cho shops=[${shopeeShopIds.join(", ")}]`,
            },
          ]),
        });
      }
    }

    const logs = [];
    const SKU_SYNC_DELAY_MS = 300;

    for (const product of products) {
      for (const channel of channelList) {
        try {
          if (channel === "shopee" && shopeeTokensByShop.size > 0) {
            for (const [sid, token] of shopeeTokensByShop.entries()) {
              const lines = await deps.syncProductToShopee(product, sid, token);
              logs.push(...lines);
              await new Promise((r) => setTimeout(r, SKU_SYNC_DELAY_MS));
            }
          } else if (channel === "woocommerce") {
            const lines = await deps.syncProductToWoo(product, wooShop);
            logs.push(...lines);
            await new Promise((r) => setTimeout(r, SKU_SYNC_DELAY_MS));
          } else if (channel === "tiktok") {
            const lines = await deps.syncProductToTikTok(product, tiktokShop);
            logs.push(...lines);
            await new Promise((r) => setTimeout(r, SKU_SYNC_DELAY_MS));
          }
        } catch (syncErr) {
          console.error(`[Bulk Channel Sync] SKU=${product.sku} channel=${channel}:`, syncErr);
          logs.push({
            productId: product.id,
            sku: product.sku,
            channel,
            action: "sync",
            success: false,
            message: syncErr?.message || String(syncErr),
          });
        }
      }
    }

    const successCount = logs.filter((l) => l.success).length;
    const failCount = logs.filter((l) => !l.success).length;
    const syncedProductIds = new Set(logs.filter((l) => l.success).map((l) => l.productId));

    if (syncedProductIds.size > 0) {
      const now = new Date().toISOString();
      const patched = products
        .filter((p) => syncedProductIds.has(p.id))
        .map((p) => ({ ...p, lastSynced: now }));
      if (patched.length) await deps.upsertProductsToStoreAsync(patched);
    }

    const failMessages = logs
      .filter((l) => !l.success)
      .map((l) => l.message)
      .filter(Boolean);
    const summaryError =
      failMessages.length > 0
        ? `Đồng bộ có lỗi: ${failMessages.slice(0, 3).join(" | ")}${failMessages.length > 3 ? " …" : ""}`
        : "Một số kênh từ chối cập nhật giá/tồn kho";

    return res.status(failCount === 0 ? 200 : 400).json({
      success: failCount === 0,
      message:
        failCount === 0
          ? "Đồng bộ thành công"
          : summaryError,
      error: failCount === 0 ? undefined : summaryError,
      logs,
      successCount,
      failCount,
      total: logs.length,
      products: products.filter((p) => syncedProductIds.has(p.id)),
    });
  } catch (error) {
    console.error("[Bulk Channel Sync]", error);
    return res.status(500).json({
      error: error?.message || "Đồng bộ đa kênh thất bại",
      logs: [],
    });
  }
}
