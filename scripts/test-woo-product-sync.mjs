import assert from "node:assert/strict";
import test from "node:test";
import { computeWooPrices } from "../services/wooCommerce.js";
import {
  buildProductWooSyncHash,
  createWooCommerceProductSync,
  groupFlatShopeeProductsForWoo,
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

test("groupFlatShopeeProductsForWoo merges flat variant rows sharing shopeeItemId into 1 parent product", () => {
  const flat = [
    {
      id: "shopee-item-8807512049-model-33089573761",
      title: "Phân Tần Treble - 1 mạch",
      sku: "PT1M",
      parentSku: "PT-TREBLE",
      modelName: "1 mạch",
      sellingPrice: 98365,
      stock: 51,
      shopeeItemId: "8807512049",
      shopeeModelId: "33089573761",
      imageUrl: "https://cf.shopee.vn/file/img1",
      tierLabels: ["1 mạch"],
    },
    {
      id: "shopee-item-8807512049-model-33089573762",
      title: "Phân Tần Treble - 2 mạch",
      sku: "PT2M",
      parentSku: "PT-TREBLE",
      modelName: "2 mạch",
      sellingPrice: 198790,
      stock: 13,
      shopeeItemId: "8807512049",
      shopeeModelId: "33089573762",
      imageUrl: "https://cf.shopee.vn/file/img2",
      tierLabels: ["2 mạch"],
    },
  ];
  const grouped = groupFlatShopeeProductsForWoo(flat);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, "shopee-item-8807512049");
  assert.equal(grouped[0].title, "Phân Tần Treble");
  assert.equal(grouped[0].sku, "PT-TREBLE");
  assert.equal(grouped[0].children.length, 2);
  assert.equal(grouped[0].images.length, 2);
});
