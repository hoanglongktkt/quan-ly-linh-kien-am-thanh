import crypto from "node:crypto";
import {
  ensureWooCategory,
  upsertShopeeProductToWoo,
  updateWooProductImages,
  updateWooProductDescription,
  batchUpdateWooStockPrice,
  draftAllWooProducts,
  computeWooPrices,
  DEFAULT_SHOPEE_DESCRIPTION_FILTER_RULES,
} from "./wooCommerce.js";
import { sleep } from "../utils/concurrency.js";

const DEFAULT_WOO_SYNC_CONFIG = {
  discountPercent: 25,
  roundUnit: 1000,
  showStrikePrice: true,
  defaultCategoryName: "Tất cả sản phẩm",
  autoSyncEnabled: true,
  enableDescriptionFilter: true,
  descriptionFilterRules: DEFAULT_SHOPEE_DESCRIPTION_FILTER_RULES,
};

function sanitizeDescriptionFilterRules(rawRules) {
  if (!Array.isArray(rawRules)) return DEFAULT_SHOPEE_DESCRIPTION_FILTER_RULES;
  return rawRules
    .filter((r) => r && typeof r === "object")
    .map((r, idx) => ({
      name: String(r.name || `Mẫu lọc ${idx + 1}`).trim() || `Mẫu lọc ${idx + 1}`,
      start: String(r.start || "").trim(),
      end: String(r.end || "").trim(),
      active: r.active !== false,
    }))
    .filter((r) => r.start && r.end);
}

export function resolveWooProductSyncConfig(channelSettings = {}) {
  const raw = channelSettings?.wooSyncConfig || {};
  const discount = Number(raw.discountPercent);
  const round = Number(raw.roundUnit);
  return {
    discountPercent: Number.isFinite(discount) ? Math.min(99, Math.max(0, discount)) : DEFAULT_WOO_SYNC_CONFIG.discountPercent,
    roundUnit: Number.isFinite(round) && round >= 1 ? Math.round(round) : DEFAULT_WOO_SYNC_CONFIG.roundUnit,
    showStrikePrice: raw.showStrikePrice !== false,
    defaultCategoryName: String(raw.defaultCategoryName || DEFAULT_WOO_SYNC_CONFIG.defaultCategoryName).trim() || "Tất cả sản phẩm",
    autoSyncEnabled: raw.autoSyncEnabled !== false,
    enableDescriptionFilter: raw.enableDescriptionFilter !== false,
    descriptionFilterRules: sanitizeDescriptionFilterRules(raw.descriptionFilterRules),
  };
}

export function buildProductWooSyncHash(product, pricingConfig) {
  const children = Array.isArray(product?.children) && product.children.length > 0
    ? product.children
    : Array.isArray(product?.children_models) && product.children_models.length > 0
      ? product.children_models
      : [];

  const sig = children.length === 0
    ? {
        s: Math.max(0, Math.round(Number(product?.stock) || 0)),
        p: computeWooPrices(product?.sellingPrice, pricingConfig),
      }
    : children.map((c) => ({
        k: String(c.id || c.sku || ""),
        s: Math.max(0, Math.round(Number(c?.stock) || 0)),
        p: computeWooPrices(c?.sellingPrice, pricingConfig),
      }));

  return crypto.createHash("sha1").update(JSON.stringify(sig)).digest("hex").slice(0, 12);
}

export function groupFlatShopeeProductsForWoo(products = []) {
  const byItemId = new Map();
  const order = [];

  for (const p of products) {
    if (!p) continue;
    const itemId = String(
      p.shopeeItemId ||
      String(p.id || "").match(/^shopee-item-(\d+)/)?.[1] ||
      "",
    ).trim();

    if (!itemId) {
      order.push({ kind: "single", row: p });
      continue;
    }

    if (!byItemId.has(itemId)) {
      const bucket = { itemId, rows: [] };
      byItemId.set(itemId, bucket);
      order.push({ kind: "group", bucket });
    }
    byItemId.get(itemId).rows.push(p);
  }

  const grouped = [];
  for (const entry of order) {
    if (entry.kind === "single") {
      grouped.push(entry.row);
      continue;
    }
    const { itemId, rows } = entry.bucket;
    const existingChildren = rows.flatMap((r) =>
      Array.isArray(r.children) && r.children.length > 0
        ? r.children
        : Array.isArray(r.children_models) && r.children_models.length > 0
          ? r.children_models
          : [],
    );

    if (rows.length === 1 && existingChildren.length === 0 && !rows[0].shopeeModelId) {
      grouped.push(rows[0]);
      continue;
    }

    const parentCandidate = rows.find((r) => !r.shopeeModelId) || rows[0];
    const childRows = existingChildren.length > 0
      ? existingChildren
      : rows.filter((r) => Boolean(r.shopeeModelId || r.modelName || r.tierLabels?.length));

    const uniqueChildren = [];
    const seenChildKeys = new Set();
    for (const c of childRows) {
      const key = String(c.shopeeModelId || c.id || c.sku || "").trim();
      if (key && seenChildKeys.has(key)) continue;
      if (key) seenChildKeys.add(key);
      uniqueChildren.push(c);
    }

    if (uniqueChildren.length === 0) {
      grouped.push(parentCandidate);
      continue;
    }

    const allImages = [];
    const seenImgs = new Set();
    for (const r of [parentCandidate, ...rows, ...uniqueChildren]) {
      const imgs = [
        ...(Array.isArray(r?.images) ? r.images : []),
        r?.imageUrl,
        r?.avatarUrl,
      ];
      for (const u of imgs) {
        const clean = typeof u === "string" ? u.trim() : String(u?.src || u?.url || "").trim();
        if (clean && /^https?:\/\//i.test(clean) && !seenImgs.has(clean)) {
          seenImgs.add(clean);
          allImages.push(clean);
        }
      }
    }

    const baseTitle = (() => {
      const rawTitle = String(parentCandidate.title || "").trim();
      if (parentCandidate.shopeeModelId && parentCandidate.modelName) {
        const suffix = ` - ${String(parentCandidate.modelName).trim()}`;
        if (rawTitle.endsWith(suffix)) return rawTitle.slice(0, -suffix.length).trim();
      }
      return rawTitle || `Shopee ${itemId}`;
    })();

    const prices = uniqueChildren.map((c) => Number(c?.sellingPrice) || 0).filter((n) => n > 0);
    const totalStock = uniqueChildren.reduce((s, c) => s + Math.max(0, Number(c?.stock) || 0), 0);

    grouped.push({
      ...parentCandidate,
      id: `shopee-item-${itemId}`,
      title: baseTitle,
      sku: String(parentCandidate.parentSku || (!parentCandidate.shopeeModelId ? parentCandidate.sku : "") || `SP-${itemId}`).trim(),
      sellingPrice: prices.length ? Math.min(...prices) : Number(parentCandidate.sellingPrice) || 0,
      stock: totalStock,
      images: allImages,
      imageUrl: allImages[0] || parentCandidate.imageUrl,
      avatarUrl: allImages[0] || parentCandidate.avatarUrl,
      children: uniqueChildren,
    });
  }

  return grouped;
}

/**
 * Create a manager for full catalog sync (Shopee -> WooCommerce) and incremental stock/price updates.
 */
export function createWooCommerceProductSync(deps) {
  let activeJob = null;
  let cancelRequested = false;

  function pickConnectedWooShop(shopId) {
    const settings = deps.loadChannelSettings();
    const wooShops = (settings?.shops || []).filter(
      (s) => s.platform === "woocommerce" && s.connected !== false && s.wooUrl,
    );
    if (!wooShops.length) return { shop: null, settings };
    const target = String(shopId || "").trim();
    const shop = target
      ? wooShops.find((s) => String(s.id || "") === target || String(s.shopId || "") === target) || wooShops[0]
      : wooShops[0];
    return { shop, settings };
  }

  function getStatus() {
    if (!activeJob) {
      return { running: false, phase: "idle", total: 0, processed: 0, succeeded: 0, failed: 0, errors: [] };
    }
    return { ...activeJob };
  }

  function stopFullSync() {
    if (!activeJob || !activeJob.running) {
      return { success: true, stopped: false, status: getStatus(), message: "Không có tiến trình đồng bộ nào đang chạy." };
    }
    cancelRequested = true;
    activeJob.message = "Đang dừng tiến trình đồng bộ...";
    return { success: true, stopped: true, status: getStatus(), message: "Đã gửi lệnh dừng đồng bộ." };
  }

  async function draftOldProducts(opts = {}) {
    if (activeJob?.running) {
      return { success: false, alreadyRunning: true, status: getStatus(), message: "Một tiến trình WooCommerce khác đang chạy." };
    }
    const { shop } = pickConnectedWooShop(opts.shopId);
    if (!shop) {
      return { success: false, updatedCount: 0, message: "Chưa kết nối shop WooCommerce nào." };
    }

    cancelRequested = false;
    activeJob = {
      running: true,
      phase: "drafting",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      shopName: shop.shopName,
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      errors: [],
      message: `Đang đưa toàn bộ sản phẩm cũ trên ${shop.shopName} về Nháp...`,
    };

    setImmediate(() => {
      void draftAllWooProducts(shop, {
        perPage: 50,
        onProgress: ({ updatedCount }) => {
          if (activeJob) {
            activeJob.processed = updatedCount;
            activeJob.succeeded = updatedCount;
            activeJob.message = `Đang đưa về Nháp: ${updatedCount} sản phẩm...`;
          }
        },
      })
        .then((res) => {
          if (!activeJob) return;
          activeJob.running = false;
          activeJob.phase = res.success ? "done" : "error";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.processed = res.updatedCount || activeJob.processed;
          activeJob.succeeded = res.updatedCount || activeJob.succeeded;
          activeJob.message = res.message || "Hoàn tất đưa sản phẩm về Nháp.";
        })
        .catch((err) => {
          if (!activeJob) return;
          activeJob.running = false;
          activeJob.phase = "error";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = err?.message || "Lỗi đưa sản phẩm về Nháp.";
        });
    });

    return {
      success: true,
      started: true,
      status: getStatus(),
      message: "Đã bắt đầu đưa toàn bộ sản phẩm Woo cũ về Nháp (chạy nền).",
    };
  }

  async function startFullSync(opts = {}) {
    if (activeJob?.running) {
      return { success: false, alreadyRunning: true, status: getStatus(), message: "Tiến trình đồng bộ WooCommerce đang chạy." };
    }

    const { shop, settings } = pickConnectedWooShop(opts.shopId);
    if (!shop) {
      return { success: false, message: "Chưa kết nối shop WooCommerce nào (hoặc Sync đang tắt)." };
    }

    const pricingConfig = {
      ...resolveWooProductSyncConfig(settings),
      ...(opts.pricingConfig || {}),
    };
    const forceResync = opts.forceResync === true;
    const onlyShopee = opts.onlyShopee !== false;
    const allProducts = await deps.loadProducts();
    const filtered = allProducts.filter((p) => {
      if (!p) return false;
      if (onlyShopee && !(p.shopeeItemId || p.shopeeId || p.channels?.includes("shopee"))) return false;
      return true;
    });
    const groupedAll = groupFlatShopeeProductsForWoo(filtered);
    const candidates = groupedAll.filter((p) => (forceResync ? true : !p.wooId));

    cancelRequested = false;
    activeJob = {
      running: true,
      phase: "starting",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      shopName: shop.shopName,
      total: candidates.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: allProducts.length - candidates.length,
      errors: [],
      message: `Chuẩn bị đồng bộ ${candidates.length} sản phẩm lên ${shop.shopName}...`,
    };

    setImmediate(() => {
      void runFullSyncJob(shop, pricingConfig, candidates, forceResync, opts.transformImageUrl).catch((err) => {
        if (activeJob) {
          activeJob.running = false;
          activeJob.phase = "error";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = err?.message || "Đồng bộ WooCommerce lỗi.";
        }
      });
    });

    return { success: true, started: true, status: getStatus() };
  }

  async function enrichMissingShopeeImages(candidates) {
    if (typeof deps.fetchShopeeImagesByItemIds !== "function" || cancelRequested) return;
    const itemIdByProduct = new Map();
    const missingItemIds = [];
    for (const p of candidates) {
      const existingImgs = Array.isArray(p?.images)
        ? p.images.filter((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
        : [];
      if (existingImgs.length > 1) continue;
      const itemId = String(
        p?.shopeeItemId || String(p?.id || "").match(/^shopee-item-(\d+)/)?.[1] || "",
      ).trim();
      if (/^\d+$/.test(itemId)) {
        if (!itemIdByProduct.has(itemId)) {
          itemIdByProduct.set(itemId, []);
          missingItemIds.push(itemId);
        }
        itemIdByProduct.get(itemId).push(p);
      }
    }
    if (missingItemIds.length === 0) return;

    activeJob.phase = "images";
    activeJob.message = `Đang lấy đủ bộ ảnh Shopee cho ${missingItemIds.length} sản phẩm...`;
    try {
      const imagesMap = await deps.fetchShopeeImagesByItemIds(missingItemIds);
      if (imagesMap && typeof imagesMap === "object") {
        for (const [iid, urls] of Object.entries(imagesMap)) {
          if (!Array.isArray(urls) || urls.length === 0) continue;
          const targets = itemIdByProduct.get(iid) || [];
          for (const prod of targets) {
            const mergedImgs = [
              ...new Set([
                ...urls,
                ...(Array.isArray(prod.images) ? prod.images : []),
                prod.imageUrl,
                prod.avatarUrl,
              ].filter((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()))),
            ];
            if (mergedImgs.length > 0) {
              prod.images = mergedImgs;
              if (!prod.imageUrl) prod.imageUrl = mergedImgs[0];
              if (!prod.avatarUrl) prod.avatarUrl = mergedImgs[0];
            }
          }
        }
      }
    } catch (imgErr) {
      console.warn("[WooSync] Không lấy thêm được ảnh Shopee:", imgErr?.message || imgErr);
    }
  }

  async function startImagesSync(opts = {}) {
    if (activeJob?.running) {
      return { success: false, alreadyRunning: true, status: getStatus(), message: "Một tiến trình đồng bộ WooCommerce đang chạy." };
    }
    const { shop } = pickConnectedWooShop(opts.shopId);
    if (!shop) {
      return { success: false, message: "Chưa kết nối shop WooCommerce nào." };
    }

    const onlyShopee = opts.onlyShopee !== false;
    const allProducts = await deps.loadProducts();
    const filtered = allProducts.filter((p) => {
      if (!p) return false;
      if (onlyShopee && !(p.shopeeItemId || p.shopeeId || p.channels?.includes("shopee"))) return false;
      return true;
    });
    const groupedAll = groupFlatShopeeProductsForWoo(filtered);
    const candidates = groupedAll.filter((p) => Boolean(p?.wooId || p?.sku || p?.parentSku));

    cancelRequested = false;
    activeJob = {
      running: true,
      phase: "starting",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      shopName: shop.shopName,
      total: candidates.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: groupedAll.length - candidates.length,
      errors: [],
      message: `Chuẩn bị cập nhật thêm ảnh cho ${candidates.length} sản phẩm trên ${shop.shopName}...`,
    };

    setImmediate(() => {
      void runImagesSyncJob(shop, candidates, opts.transformImageUrl).catch((err) => {
        if (activeJob) {
          activeJob.running = false;
          activeJob.phase = "error";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = err?.message || "Cập nhật ảnh WooCommerce lỗi.";
        }
      });
    });

    return { success: true, started: true, status: getStatus() };
  }

  async function runImagesSyncJob(shop, candidates, transformImageUrl) {
    try {
      await enrichMissingShopeeImages(candidates);

      activeJob.phase = "syncing";
      const SAVE_BATCH_SIZE = 10;
      const dirtyRows = [];

      for (let i = 0; i < candidates.length; i++) {
        if (cancelRequested) {
          if (dirtyRows.length > 0) {
            await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
          }
          activeJob.running = false;
          activeJob.phase = "stopped";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = `Đã dừng cập nhật ảnh ở ${activeJob.processed}/${candidates.length} (OK: ${activeJob.succeeded}, Bỏ qua: ${activeJob.skipped}, Lỗi: ${activeJob.failed}).`;
          return;
        }

        const product = candidates[i];
        activeJob.message = `Đang cập nhật ảnh (${i + 1}/${candidates.length}): ${String(product.title || product.sku || "").slice(0, 50)}`;

        try {
          const res = await updateWooProductImages(shop, product, { transformImageUrl });
          if (res.success && res.wooId) {
            dirtyRows.push({
              ...product,
              wooId: String(res.wooId),
              channels: [...new Set([...(Array.isArray(product.channels) ? product.channels : []), "woocommerce"])],
            });
            activeJob.succeeded++;
          } else if (res.skipped) {
            activeJob.skipped++;
          } else {
            activeJob.failed++;
            if (activeJob.errors.length < 30) {
              activeJob.errors.push({
                sku: product.sku || product.id,
                title: product.title || "",
                message: res.message || "Lỗi cập nhật ảnh",
              });
            }
          }
        } catch (err) {
          activeJob.failed++;
          if (activeJob.errors.length < 30) {
            activeJob.errors.push({
              sku: product.sku || product.id,
              title: product.title || "",
              message: err?.message || String(err),
            });
          }
        }

        activeJob.processed++;

        if (dirtyRows.length >= SAVE_BATCH_SIZE) {
          await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
        }

        await sleep(180);
      }

      if (dirtyRows.length > 0) {
        await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
      }

      activeJob.running = false;
      activeJob.phase = "done";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = `Hoàn tất cập nhật ảnh: ${activeJob.succeeded}/${candidates.length} thành công, ${activeJob.skipped} bỏ qua, ${activeJob.failed} lỗi.`;
    } catch (err) {
      activeJob.running = false;
      activeJob.phase = "error";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = err?.message || "Lỗi cập nhật ảnh WooCommerce.";
    }
  }

  async function startCleanDescriptionsSync(opts = {}) {
    if (activeJob?.running) {
      return { success: false, alreadyRunning: true, status: getStatus(), message: "Một tiến trình đồng bộ WooCommerce đang chạy." };
    }
    const { shop, settings } = pickConnectedWooShop(opts.shopId);
    if (!shop) {
      return { success: false, message: "Chưa kết nối shop WooCommerce nào." };
    }

    const baseConfig = resolveWooProductSyncConfig(settings);
    const pricingConfig = {
      ...baseConfig,
      ...(opts.pricingConfig || {}),
      enableDescriptionFilter: opts.pricingConfig?.enableDescriptionFilter !== undefined
        ? Boolean(opts.pricingConfig.enableDescriptionFilter)
        : baseConfig.enableDescriptionFilter,
      descriptionFilterRules: Array.isArray(opts.pricingConfig?.descriptionFilterRules)
        ? sanitizeDescriptionFilterRules(opts.pricingConfig.descriptionFilterRules)
        : baseConfig.descriptionFilterRules,
    };

    if (!pricingConfig.enableDescriptionFilter || !pricingConfig.descriptionFilterRules.length) {
      return { success: false, message: "Bộ lọc nội quy đang tắt hoặc chưa có mẫu lọc nào đang bật." };
    }

    const onlyShopee = opts.onlyShopee !== false;
    const allProducts = await deps.loadProducts();
    const filtered = allProducts.filter((p) => {
      if (!p) return false;
      if (onlyShopee && !(p.shopeeItemId || p.shopeeId || p.channels?.includes("shopee"))) return false;
      return true;
    });
    const groupedAll = groupFlatShopeeProductsForWoo(filtered);
    const candidates = groupedAll.filter((p) => Boolean(p?.wooId || p?.sku || p?.parentSku));

    cancelRequested = false;
    activeJob = {
      running: true,
      phase: "starting",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      shopName: shop.shopName,
      total: candidates.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: groupedAll.length - candidates.length,
      errors: [],
      message: `Chuẩn bị lọc xóa nội quy mô tả cho ${candidates.length} sản phẩm trên ${shop.shopName}...`,
    };

    setImmediate(() => {
      void runCleanDescriptionsJob(shop, pricingConfig, candidates).catch((err) => {
        if (activeJob) {
          activeJob.running = false;
          activeJob.phase = "error";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = err?.message || "Lọc mô tả WooCommerce lỗi.";
        }
      });
    });

    return { success: true, started: true, status: getStatus() };
  }

  async function runCleanDescriptionsJob(shop, pricingConfig, candidates) {
    try {
      activeJob.phase = "syncing";
      const SAVE_BATCH_SIZE = 10;
      const dirtyRows = [];

      for (let i = 0; i < candidates.length; i++) {
        if (cancelRequested) {
          if (dirtyRows.length > 0) {
            await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
          }
          activeJob.running = false;
          activeJob.phase = "stopped";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = `Đã dừng lọc mô tả ở ${activeJob.processed}/${candidates.length} (Đã lọc: ${activeJob.succeeded}, Không cần đổi: ${activeJob.skipped}, Lỗi: ${activeJob.failed}).`;
          return;
        }

        const product = candidates[i];
        activeJob.message = `Đang lọc mô tả (${i + 1}/${candidates.length}): ${String(product.title || product.sku || "").slice(0, 50)}`;

        try {
          const res = await updateWooProductDescription(shop, product, { pricingConfig });
          if (res.success && !res.skipped) {
            if (res.wooId && res.wooId !== product.wooId) {
              dirtyRows.push({ ...product, wooId: String(res.wooId) });
            }
            activeJob.succeeded++;
          } else if (res.skipped) {
            activeJob.skipped++;
          } else {
            activeJob.failed++;
            if (activeJob.errors.length < 30) {
              activeJob.errors.push({
                sku: product.sku || product.id,
                title: product.title || "",
                message: res.message || "Lỗi lọc mô tả",
              });
            }
          }
        } catch (err) {
          activeJob.failed++;
          if (activeJob.errors.length < 30) {
            activeJob.errors.push({
              sku: product.sku || product.id,
              title: product.title || "",
              message: err?.message || String(err),
            });
          }
        }

        activeJob.processed++;
        if (dirtyRows.length >= SAVE_BATCH_SIZE) {
          await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
        }
        await sleep(160);
      }

      if (dirtyRows.length > 0) {
        await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
      }

      activeJob.running = false;
      activeJob.phase = "done";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = `Hoàn tất lọc mô tả: ${activeJob.succeeded} SP đã xóa nội quy, ${activeJob.skipped} bỏ qua, ${activeJob.failed} lỗi.`;
    } catch (err) {
      activeJob.running = false;
      activeJob.phase = "error";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = err?.message || "Lỗi lọc mô tả WooCommerce.";
    }
  }

  async function runFullSyncJob(shop, pricingConfig, candidates, forceResync, transformImageUrl) {
    try {
      activeJob.phase = "category";
      activeJob.message = `Kiểm tra danh mục "${pricingConfig.defaultCategoryName}" trên WooCommerce...`;
      const categoryId = await ensureWooCategory(shop, pricingConfig.defaultCategoryName);
      const categoryIds = categoryId ? [categoryId] : [];

      // Bổ sung bộ ảnh gallery từ Shopee cho các sản phẩm trong OMS chưa có đủ ảnh (>1 ảnh)
      await enrichMissingShopeeImages(candidates);

      activeJob.phase = "syncing";
      const SAVE_BATCH_SIZE = 10;
      const dirtyRows = [];

      for (let i = 0; i < candidates.length; i++) {
        if (cancelRequested) {
          if (dirtyRows.length > 0) {
            await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
          }
          activeJob.running = false;
          activeJob.phase = "stopped";
          activeJob.finishedAt = new Date().toISOString();
          activeJob.message = `Đã dừng ở ${activeJob.processed}/${candidates.length} (OK: ${activeJob.succeeded}, Lỗi: ${activeJob.failed}).`;
          return;
        }
        const product = candidates[i];
        activeJob.message = `Đang đẩy (${i + 1}/${candidates.length}): ${String(product.title || product.sku || "").slice(0, 50)}`;

        try {
          const targetProduct = forceResync
            ? {
                ...product,
                wooId: undefined,
                children: Array.isArray(product.children)
                  ? product.children.map((c) => ({ ...c, wooVariationId: undefined }))
                  : product.children,
              }
            : product;

          const res = await upsertShopeeProductToWoo(shop, targetProduct, {
            pricingConfig,
            categoryIds,
            includeImages: true,
            transformImageUrl,
          });

          if (res.success && res.wooId) {
            const nowIso = new Date().toISOString();
            const updatedChildren = Array.isArray(product.children)
              ? product.children.map((c) => {
                  const key = String(c.id || c.sku || "").trim();
                  const varId = res.variationIds?.[key] || c.wooVariationId;
                  return varId ? { ...c, wooVariationId: String(varId) } : c;
                })
              : product.children;

            const nextProduct = {
              ...product,
              wooId: String(res.wooId),
              channels: [...new Set([...(Array.isArray(product.channels) ? product.channels : []), "woocommerce"])],
              children: updatedChildren,
              wooLastSyncedAt: nowIso,
              wooSyncHash: buildProductWooSyncHash({ ...product, children: updatedChildren }, pricingConfig),
            };
            dirtyRows.push(nextProduct);
            activeJob.succeeded++;
          } else {
            activeJob.failed++;
            if (activeJob.errors.length < 30) {
              activeJob.errors.push({
                sku: product.sku || product.id,
                title: product.title || "",
                message: res.message || "Lỗi không xác định",
              });
            }
          }
        } catch (err) {
          activeJob.failed++;
          if (activeJob.errors.length < 30) {
            activeJob.errors.push({
              sku: product.sku || product.id,
              title: product.title || "",
              message: err?.message || String(err),
            });
          }
        }

        activeJob.processed++;

        if (dirtyRows.length >= SAVE_BATCH_SIZE) {
          await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
        }

        await sleep(180);
      }

      if (dirtyRows.length > 0) {
        await deps.upsertProducts(dirtyRows.splice(0, dirtyRows.length));
      }

      activeJob.running = false;
      activeJob.phase = "done";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = `Hoàn tất: ${activeJob.succeeded} thành công, ${activeJob.failed} lỗi.`;
    } catch (err) {
      activeJob.running = false;
      activeJob.phase = "error";
      activeJob.finishedAt = new Date().toISOString();
      activeJob.message = err?.message || String(err);
    }
  }

  /**
   * Incremental fast sync: push changed stock/price to WooCommerce for linked products (no images).
   */
  async function syncChangedStockPrices(productsToCheck, opts = {}) {
    const { shop, settings } = pickConnectedWooShop(opts.shopId);
    if (!shop) return { success: false, updated: 0, skipped: true };

    const pricingConfig = resolveWooProductSyncConfig(settings);
    if (!opts.force && !pricingConfig.autoSyncEnabled) {
      return { success: true, updated: 0, skipped: true };
    }

    const changed = [];
    const nextHashes = new Map();
    for (const p of productsToCheck || []) {
      if (!p?.wooId) continue;
      const hash = buildProductWooSyncHash(p, pricingConfig);
      if (opts.force || p.wooSyncHash !== hash) {
        changed.push(p);
        nextHashes.set(p.id, hash);
      }
    }

    if (changed.length === 0) {
      return { success: true, updated: 0, skipped: false };
    }

    const res = await batchUpdateWooStockPrice(shop, changed, pricingConfig);
    if (res.updated > 0) {
      const nowIso = new Date().toISOString();
      const updatedRows = changed.map((p) => ({
        ...p,
        wooLastSyncedAt: nowIso,
        wooSyncHash: nextHashes.get(p.id),
      }));
      await deps.upsertProducts(updatedRows);
    }
    return res;
  }

  return {
    getStatus,
    stopFullSync,
    draftOldProducts,
    startFullSync,
    startImagesSync,
    startCleanDescriptionsSync,
    syncChangedStockPrices,
  };
}
