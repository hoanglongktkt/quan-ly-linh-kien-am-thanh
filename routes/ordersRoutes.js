import { Router } from "express";
import {
  refreshOrders,
  queryOrders,
  getOrderCounts,
  getFulfillmentProductsSummary,
  getOrderEvents,
  listOrders,
  cleanupHandedOver,
  cleanupShipped,
  getCleanupShippedStatus,
  recalculateOrderCounts,
  batchDeleteOrders,
  cleanupLabelPdfs,
  cleanupProcessedPickup,
  lookupOrder,
  scannerSync,
  cleanupMockOrders,
  deleteGhostOrders,
  healCorruptedFlags,
  hydrateTracking,
  enrichTracking,
  healTrackingCancelled,
  reclassifyCancelReturns,
  forceResyncStuck,
  triggerFixStuckOrders,
  reconcileHandedOver,
  patchOrder,
  confirmReturnReceived,
  deleteOrder,
  handOverCarrierById,
  handOverCarrierByCode,
  handOverCarrierBulk,
  healHandedOver,
  createManualOrder,
  createPosOrder,
  getPosOrder,
  editPosOrder,
  editExternalOrder,
  deleteExternalOrder,
  printExternalWaybill,
  streamExternalWaybillFile,
  syncGhnOrderStatus,
  cancelGhnOrder,
  resetPrintStatus,
  updatePrintStatus,
  markPrinted,
  checkPdfOnDisk,
} from "../controllers/ordersController.js";
import { pullOrders, quickSyncOrders, syncOrders } from "../controllers/shopeeOrdersController.js";
import { fastProcessOrders } from "../controllers/shopeeShipController.js";
import { saveScanOrders, listDonHoanHuy } from "../controllers/scanController.js";
import {
  enqueueScanBg,
  getScanBgStatus,
  ackScanBg,
} from "../controllers/scanBgController.js";
import {
  getReturnAlerts,
  ackReturnAlertsApi,
  getProcessedCancelAlerts,
  ackProcessedCancelAlertsApi,
} from "../controllers/returnAlertController.js";
import { scanBulkUpdate } from "../controllers/scanBulkController.js";
import { parseOrderAddress } from "../controllers/parseAddressController.js";
import { asyncHandler } from "../middlewares/errorHandler.js";
import { listOrderDrafts, saveOrderDraft, deleteOrderDraft, withOrderDraft } from "../controllers/orderDraftsController.js";
const router = Router();
const h = asyncHandler;

// PHẢI đứng trước mọi route khác. Bản public thật được mount ở server.ts
// TRƯỚC authMiddleware — file này chỉ để router không 404 nếu request lọt tới.
router.get("/system/heal-corrupted-flags", h(healCorruptedFlags));
// Static paths trước :id / :orderSn
/** Tạm: xóa 3 đơn ảo. Bản public nằm trước auth ở server.ts. */
router.get("/system/delete-ghost-orders", h(deleteGhostOrders));
router.get("/refresh", h(refreshOrders));
router.get("/query", h(queryOrders));
router.get("/counts", h(getOrderCounts));
/** Badge count nhanh — chỉ countDocuments Mongo, không gọi Shopee / không trả list. */
router.get("/counter", h(getOrderCounts));
/** SSE đã gỡ (cPanel cắt kết nối 45s) — 204 để EventSource của bundle cũ dừng hẳn, không retry. */
router.get("/live", (_req, res) => res.status(204).end());
router.get("/products-summary", h(getFulfillmentProductsSummary));
router.get("/lookup", h(lookupOrder));
/** Sync siêu tốc máy quét — chỉ order_id / tracking_code / return_waybill / status. */
router.get("/scanner-sync", h(scannerSync));
/** Sync = ACK + background job; list/refresh = Mongo read-only. */
router.post("/sync", syncOrders);
router.post("/pull", pullOrders);
router.post("/quick-sync", quickSyncOrders);
router.post("/fast-process", fastProcessOrders);
router.post("/cleanup-handed-over", h(cleanupHandedOver));
router.post("/cleanup-shipped", h(cleanupShipped));
router.get("/cleanup-shipped", h(getCleanupShippedStatus));
router.post("/recalculate-counts", h(recalculateOrderCounts));
router.post("/batch-delete", h(batchDeleteOrders));
router.post("/cleanup-label-pdfs", h(cleanupLabelPdfs));
router.post("/cleanup-processed-pickup", h(cleanupProcessedPickup));
router.post("/cleanup-mock", h(cleanupMockOrders));
router.post("/hydrate-tracking", h(hydrateTracking));
router.post("/enrich-tracking", h(enrichTracking));
/** Heal data cũ: đơn hủy/hoàn thiếu mã — GET hoặc POST đều được. */
router.get("/heal-tracking-cancelled", h(healTrackingCancelled));
router.post("/heal-tracking-cancelled", h(healTrackingCancelled));
router.post("/reclassify-cancel-returns", h(reclassifyCancelReturns));
router.get("/reclassify-cancel-returns", h(reclassifyCancelReturns));
router.post("/force-resync-stuck", h(forceResyncStuck));
router.post("/trigger-fix-stuck-orders", h(triggerFixStuckOrders));
router.post("/reconcile-handed-over", h(reconcileHandedOver));
router.post("/hand-over-carrier/bulk", h(handOverCarrierBulk));
router.post("/hand-over-carrier", h(handOverCarrierByCode));
router.post("/heal-handed-over", h(healHandedOver));
router.get("/drafts", h(listOrderDrafts));
router.post("/drafts", h(saveOrderDraft));
router.put("/drafts/:id", h(saveOrderDraft));
router.delete("/drafts/:id", h(deleteOrderDraft));
router.post("/manual", h(withOrderDraft(createManualOrder, "manual")));
router.post("/pos", h(withOrderDraft(createPosOrder, "pos")));
router.get("/pos/features", (_req, res) => res.set("Cache-Control", "no-store").json({ edit: true }));
router.get("/pos/:id", h(getPosOrder));
router.put("/pos/:id", h(editPosOrder));
router.post("/external/print-waybill", h(printExternalWaybill));
router.patch("/external/:id", h(editExternalOrder));
router.delete("/external/:id", h(deleteExternalOrder));
router.get("/external/waybill-file/:orderSn", h(streamExternalWaybillFile));
router.get("/don-hoan-huy", h(listDonHoanHuy));
router.post("/don-hoan-huy", h(saveScanOrders));
router.post("/scan-bg-enqueue", h(enqueueScanBg));
router.get("/scan-bg-status", h(getScanBgStatus));
router.post("/scan-bg-ack", h(ackScanBg));
router.get("/return-alerts", h(getReturnAlerts));
router.post("/return-alerts-ack", h(ackReturnAlertsApi));
router.get("/processed-cancel-alerts", h(getProcessedCancelAlerts));
router.post("/processed-cancel-alerts-ack", h(ackProcessedCancelAlertsApi));
router.post("/scan-bulk-update", h(scanBulkUpdate));
router.post("/parse-address", h(parseOrderAddress));
router.post("/confirm-return-received", h(confirmReturnReceived));
router.post("/reset-print-status", h(resetPrintStatus));
router.post("/update-print-status", h(updatePrintStatus));
router.post("/check-pdf-on-disk", h(checkPdfOnDisk));
router.post("/mark-printed", h(markPrinted));
router.get("/:orderSn/events", h(getOrderEvents));
router.post("/:id/hand-over-carrier", h(handOverCarrierById));
router.post("/:id/confirm-return-received", h(confirmReturnReceived));
router.post("/:id/sync-ghn", h(syncGhnOrderStatus));
router.post("/:id/cancel-ghn", h(cancelGhnOrder));
router.get("/", h(listOrders));
router.patch("/:id", h(patchOrder));
router.delete("/:id", h(deleteOrder));

export default router;
export { router };
