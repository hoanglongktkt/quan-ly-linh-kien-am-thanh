import { Router } from "express";
import {
  listProducts,
  listInventorySkuDuplicates,
  cleanupInventorySkuDuplicates,
  cleanupInventorySkuDuplicatesBulk,
  cleanupInventorySkuSelection,
  searchProducts,
  handleProductSyncShopee,
  updateProductPrice,
  createProduct,
  replaceProducts,
  patchProduct,
  patchProductSku,
  patchImportPriceBySku,
  patchSellingPriceBySku,
  bulkImportPrice,
  inventoryBalance,
  bulkSaveProducts,
  deleteProduct,
  clearAllProducts,
  bulkUpdateProducts,
  bulkUpdatePrices,
  bulkChannelSync,
} from "../controllers/productsController.js";
import { previewItemVariants } from "../controllers/shopeeProductsController.js";

const router = Router();

router.get("/search", searchProducts);
// Tên chuẩn mà frontend Kho gốc sử dụng; giữ alias cũ để tương thích ngược.
router.get("/duplicates", listInventorySkuDuplicates);
router.post("/duplicates/cleanup", cleanupInventorySkuDuplicates);
router.post("/duplicates/cleanup-bulk", cleanupInventorySkuDuplicatesBulk);
router.post("/duplicates/selection", cleanupInventorySkuSelection);
router.get("/sku-duplicates", listInventorySkuDuplicates);
router.post("/sync-shopee", handleProductSyncShopee);
router.post("/update-price", updateProductPrice);
// Alias ổn định — ĐẶT TRƯỚC route /:id/*
router.post("/shopee-item-preview", previewItemVariants);
router.get("/shopee-item-preview", previewItemVariants);
router.post("/:id/sync-shopee", handleProductSyncShopee);
router.put("/replace", replaceProducts);
router.post("/inventory-balance", inventoryBalance);
router.post("/bulk-import-price", bulkImportPrice);
router.post("/bulk-save", bulkSaveProducts);
router.post("/clear-all", clearAllProducts);
router.post("/bulk-update", bulkUpdateProducts);
router.post("/bulk-update-prices", bulkUpdatePrices);
router.post("/bulk-channel-sync", bulkChannelSync);
router.get("/", listProducts);
router.post("/", createProduct);
/** Phải đặt trước PATCH /:id — cập nhật giá nhập theo SKU toàn kho. */
router.patch("/import-price-by-sku", patchImportPriceBySku);
/** Cập nhật giá bán kho theo SKU + đồng bộ Shopee/TikTok. */
router.patch("/selling-price-by-sku", patchSellingPriceBySku);
/** Chỉ đổi SKU nội bộ — đặt trước PATCH /:id. */
router.patch("/:id/sku", patchProductSku);
router.patch("/:id", patchProduct);
router.delete("/:id", deleteProduct);

export default router;
export { router };

/** Handlers mount ngoài /api/products — dùng trực tiếp từ server.ts */
export {
  getLocalInventory,
  refreshLocalInventory,
  syncStock,
  handleInventoryClearAll,
} from "../controllers/productsController.js";
