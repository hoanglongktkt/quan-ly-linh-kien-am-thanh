import crypto from "node:crypto";
import {
  ensureWooCategory,
  upsertShopeeProductToWoo,
  batchUpdateWooStockPrice,
  draftAllWooProducts,
  computeWooPrices,
} from "./wooCommerce.js";
import { sleep } from "../utils/concurrency.js";

const DEFAULT_WOO_SYNC_CONFIG = {
  discountPercent: 25,
  roundUnit: 1000,
  showStrikePrice: true,
  defaultCategoryName: "Tất cả sản phẩm",
  autoSyncEnabled: true,
};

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
    const { shop } = pickConnectedWooShop(opts.shopId);
    if (!shop) {
      return { success: false, updatedCount: 0, message: "Chưa kết nối shop WooCommerce nào." };
    }
    return draftAllWooProducts(shop, { perPage: 50 });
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
    const candidates = allProducts.filter((p) => {
      if (!p) return false;
      if (onlyShopee && !(p.shopeeItemId || p.shopeeId || p.channels?.includes("shopee"))) return false;
      if (!forceResync && p.wooId) return false;
      return true;
    });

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

  async function runFullSyncJob(shop, pricingConfig, candidates, forceResync, transformImageUrl) {
    try {
      activeJob.phase = "category";
      activeJob.message = `Kiểm tra danh mục "${pricingConfig.defaultCategoryName}" trên WooCommerce...`;
      const categoryId = await ensureWooCategory(shop, pricingConfig.defaultCategoryName);
      const categoryIds = categoryId ? [categoryId] : [];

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
    syncChangedStockPrices,
  };
}
