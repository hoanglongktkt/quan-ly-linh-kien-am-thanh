import assert from "node:assert/strict";
import test from "node:test";
import { computeWooPrices } from "../services/wooCommerce.js";
import {
  buildProductWooSyncHash,
  createWooCommerceProductSync,
  resolveWooProductSyncConfig,
} from "../services/wooCommerceProductSync.js";

test("computeWooPrices applies 25% discount, 1000 rounding, and strike-through regular_price", () => {
  const res = computeWooPrices(200000, { discountPercent: 25, roundUnit: 1000, showStrikePrice: true });
  assert.deepEqual(res, { regularPrice: "200000", salePrice: "150000" });

  const rounded = computeWooPrices(199000, { discountPercent: 25, roundUnit: 1000, showStrikePrice: true });
  // 199000 * 0.75 = 149250 -> rounds to 149000
  assert.deepEqual(rounded, { regularPrice: "199000", salePrice: "149000" });

  const singlePrice = computeWooPrices(200000, { discountPercent: 25, roundUnit: 1000, showStrikePrice: false });
  assert.deepEqual(singlePrice, { regularPrice: "150000", salePrice: "" });
});

test("resolveWooProductSyncConfig defaults to 25% off, 1000 rounding, Tất cả sản phẩm", () => {
  const cfg = resolveWooProductSyncConfig({});
  assert.equal(cfg.discountPercent, 25);
  assert.equal(cfg.roundUnit, 1000);
  assert.equal(cfg.showStrikePrice, true);
  assert.equal(cfg.defaultCategoryName, "Tất cả sản phẩm");
  assert.equal(cfg.autoSyncEnabled, true);
});

test("buildProductWooSyncHash changes when stock or price changes", () => {
  const cfg = resolveWooProductSyncConfig({});
  const p1 = {
    id: "p1",
    sellingPrice: 100000,
    stock: 10,
    children: [
      { id: "c1", sku: "SKU-1", sellingPrice: 100000, stock: 5 },
    ],
  };
  const p2 = {
    ...p1,
    children: [{ id: "c1", sku: "SKU-1", sellingPrice: 100000, stock: 4 }],
  };
  assert.notEqual(buildProductWooSyncHash(p1, cfg), buildProductWooSyncHash(p2, cfg));
});

test("createWooCommerceProductSync skips syncChangedStockPrices when autoSyncEnabled is false", async () => {
  const sync = createWooCommerceProductSync({
    loadChannelSettings: () => ({
      wooSyncConfig: { autoSyncEnabled: false },
      shops: [{ platform: "woocommerce", connected: true, wooUrl: "https://example.com", shopId: "ck", apiKey: "cs" }],
    }),
    loadProducts: async () => [],
    upsertProducts: async () => 0,
  });
  const res = await sync.syncChangedStockPrices([{ id: "p1", wooId: "123", sellingPrice: 100000, stock: 5 }]);
  assert.equal(res.skipped, true);
  assert.equal(res.updated, 0);
});
