import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebhookJob from "../models/WebhookJob.js";
import mongoose from "mongoose";
import { processShopeeWebhookPayload } from "../controllers/shopeeWebhookController.js";
import { webhookObservation } from "../modules/operations/telemetry.js";
import * as oldWebhook from "../src/webhooks/shopeeWebhookHandler.ts";
import * as webhook from "../modules/webhooks/shopeeWebhookHandler.ts";
import * as oldQueue from "../services/webhookJobQueue.js";
import * as queue from "../modules/jobs/webhookJobQueue.js";
import * as oldPdf from "../services/orderSync/labelPdfQueue.js";
import * as pdf from "../modules/logistics/pdfQueue.js";
import { verifyShopeeWebhookSignature } from "../modules/webhooks/shopeeSignature.ts";
import { parseWebhookBody } from "../modules/webhooks/payload.ts";
import { readShopeePushData, extractShopeeWebhookRawStatus } from "../modules/webhooks/pushData.ts";
import { normalizeScannedCode } from "../modules/orders/scanCode.ts";
import { isValidTrackingNo, coerceShopeeWatermarkDate } from "../modules/orders/repositoryValues.ts";
import * as oldTracking from "../src/utils/orderTracking.ts";
import * as tracking from "../modules/logistics/tracking.ts";
import * as oldHandover from "../src/utils/orderHandover.ts";
import * as handover from "../modules/logistics/handover.ts";
import * as oldScheduler from "../cron/index.js";
import * as scheduler from "../modules/shopee-sync/scheduler.js";
import { findOrderRecord, resolveOrdersFromRequest } from "../modules/orders/lookupService.js";
import { shouldCreateProcessedCancelAlert } from "../modules/orders/processedCancelAlert.ts";
import { createProduct, deleteProduct, initProductsController } from "../controllers/productsController.js";

import { buildCancelReturnCarrierFilter } from "../src/utils/shippingCarrier.ts";

function matchesCarrierQuery(doc, filter) {
  return Object.entries(filter).every(([path, condition]) => {
    if (path === '$and') return condition.every((part) => matchesCarrierQuery(doc, part));
    if (path === '$or') return condition.some((part) => matchesCarrierQuery(doc, part));
    if (path === '$nor') return !condition.some((part) => matchesCarrierQuery(doc, part));
    const value = path.split('.').reduce((parent, field) => parent?.[field], doc);
    return typeof value === 'string' && condition.$regex.test(value);
  });
}

test('bộ lọc hủy/hoàn xếp đúng GHN, Viettel và không trùng nhóm Khác', () => {
  const groups = ['ghn', 'viettel', 'instant', 'spx', 'other'];
  for (const [doc, expected] of [
    [{ shipping_carrier: 'Giao Hàng Nhanh' }, 'ghn'],
    [{ data: { package_list: [{ tracking_number: 'GYTEST01' }] } }, 'ghn'],
    [{ data: { return_tracking_no: 'GYTEST02' } }, 'ghn'],
    [{ data: { carrier: 'Viettel Post' } }, 'viettel'],
    [{ checkoutShippingCarrier: 'VTP' }, 'viettel'],
    [{ shipping_carrier: 'SPX Express' }, 'spx'],
    [{ shipping_carrier: 'SPX Express', shipping_type: 'Hỏa tốc' }, 'instant'],
    [{ shipping_carrier: 'J&T Express' }, 'other'],
    [{ channel: 'shopee' }, 'other'],
  ]) {
    assert.deepEqual(groups.filter((group) => matchesCarrierQuery(doc, buildCancelReturnCarrierFilter(group))), [expected]);
  }
  assert.equal(buildCancelReturnCarrierFilter('all'), null);
});

// Mô phỏng trạng thái sàn cập nhật chậm sau xác nhận/in, không đụng dữ liệu thật.
test("đơn đã xác nhận hoặc in chỉ thuộc tab đã xử lý khi sàn còn chờ lấy hàng", () => {
  for (const raw of ["READY_TO_SHIP", "RETRY_SHIP", "PROCESSED"]) {
    for (const flags of [{}, { isPrepared: true }, { isPrinted: true }, { isPrepared: true, isPrinted: true }]) {
      const order = { channel: "shopee", status: "unprocessed", shopee_order_status: raw, trackingNumber: "SPX123456", ...flags };
      const packed = flags.isPrepared === true || flags.isPrinted === true;
      assert.equal(handover.matchesProcessedPickupTab(order), packed);
      assert.equal(handover.matchesUnprocessedPickupTab(order), !packed);
      for (const patch of [{ is_handed_over: true }, { status: "shipping" }, { status: "cancelled" }, { status: "completed" }]) {
        assert.equal(handover.matchesProcessedPickupTab({ ...order, ...patch }), false);
        assert.equal(handover.matchesUnprocessedPickupTab({ ...order, ...patch }), false);
      }
    }
  }
});

// Kiểm tra compatibility và singleton để import cũ/mới không tạo hai worker.
test("import cũ/mới cùng hàm và cùng trạng thái", () => {
  for (const key of Object.keys(oldWebhook)) assert.equal(oldWebhook[key], webhook[key]);
  for (const key of Object.keys(oldQueue)) assert.equal(oldQueue[key], queue[key]);
  for (const key of Object.keys(oldPdf)) assert.equal(oldPdf[key], pdf[key]);
  for (const [oldModule, newModule] of [[oldTracking, tracking], [oldHandover, handover], [oldScheduler, scheduler]]) {
    assert.deepEqual(Object.keys(oldModule), Object.keys(newModule));
    for (const key of Object.keys(oldModule)) assert.equal(oldModule[key], newModule[key]);
  }
});

test("cảnh báo đơn đã xử lý rồi bị hủy chỉ phát đúng điều kiện", () => {
  const now = new Date('2026-11-30T05:00:00.000Z');
  const sameDay = new Date('2026-11-30T04:00:00.000Z');
  const previous = {
    shopee_order_status: 'READY_TO_SHIP',
    isPrinted: true,
    lastPrintedAt: sameDay,
  };
  assert.equal(shouldCreateProcessedCancelAlert({
    current: previous,
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), true);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { ...previous, lastPrintedAt: new Date('2026-11-29T14:00:00.000Z') },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { shopee_order_status: 'READY_TO_SHIP' },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: previous,
    incoming: { shopee_order_status: 'IN_CANCEL' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { ...previous, shopee_order_status: 'CANCELLED' },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
});

test("lookup giữ fallback ID, chuẩn hóa mã và loại đơn trùng", () => {
  const orders = [{ id: "shopee-ABC-123", orderSn: "ABC-123" }, { id: "local-2", orderSn: "XYZ" }];
  assert.equal(findOrderRecord(orders, " abc123 ").order, orders[0]);
  assert.equal(findOrderRecord(orders, "SHOPEE-ABC-123").index, 0);
  assert.equal(findOrderRecord(orders, "unknown"), null);
  assert.deepEqual(resolveOrdersFromRequest(orders, ["shopee-ABC-123"], ["ABC-123", "XYZ"]).map((hit) => hit.index), [0, 1]);
});

test("payload giữ uint64, data dạng chuỗi và fallback trạng thái", () => {
  const body = Buffer.from('{"shop_id":1234567890123456789,"data":"{\\"ordersn\\":\\"ABC\\",\\"status\\":\\"ready_to_ship\\"}"}');
  const payload = parseWebhookBody(body);
  assert.equal(payload.shop_id, "1234567890123456789");
  assert.equal(webhook.webhookOrderKey(payload), "1234567890123456789:ABC");
  assert.equal(extractShopeeWebhookRawStatus(payload), "READY_TO_SHIP");
  assert.deepEqual(readShopeePushData({ data: "invalid", status: "UNPAID" }), { data: "invalid", status: "UNPAID" });
  assert.equal(parseWebhookBody("[]"), null);
  assert.equal(parseWebhookBody(""), null);
  assert.equal(normalizeScannedCode(" ab-c "), "AB-C");
  assert.equal(isValidTrackingNo("0FG123"), false);
  assert.equal(isValidTrackingNo("GHN123456"), true);
  assert.equal(coerceShopeeWatermarkDate(1700000000).getTime(), 1700000000000);
  assert.equal(coerceShopeeWatermarkDate("invalid"), null);
});

// HTTP local + Mongo giả: không gọi API sàn hoặc ghi dữ liệu thật.
test("webhook ACK trước Mongo, enqueue, lỗi queue và HMAC giữ hành vi cũ", async (t) => {
  const previous = { key: process.env.SHOPEE_PARTNER_KEY, id: process.env.SHOPEE_PARTNER_ID };
  process.env.SHOPEE_PARTNER_KEY = "local-test-key";
  process.env.SHOPEE_PARTNER_ID = "123";
  t.after(() => {
    for (const [name, value] of [["SHOPEE_PARTNER_KEY", previous.key], ["SHOPEE_PARTNER_ID", previous.id]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const rows = [];
  let releaseWrite;
  let failQueue = false;
  let overflow = 0;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  t.mock.method(WebhookJob, "create", async (row) => {
    if (failQueue) throw new Error("test_queue_failure");
    await writeGate;
    rows.push(row);
    return row;
  });
  const app = express();
  app.use("/api/shopee", webhook.createShopeeWebhookRouter(async () => {}, "/webhook", {
    onQueueOverflow: () => { overflow += 1; },
  }));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => { releaseWrite(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/shopee/webhook`;
  assert.equal((await fetch(url)).status, 200);
  const body = JSON.stringify({ shop_id: "123", data: { ordersn: "ABC", status: "UNPAID", update_time: Math.floor(Date.now() / 1000) } });
  const signature = crypto.createHmac("sha256", "local-test-key").update(url + "|" + body).digest("hex");
  assert.equal(verifyShopeeWebhookSignature(Buffer.from(body), signature, url), true);
  assert.equal(verifyShopeeWebhookSignature(Buffer.from(body), "bad", url), false);
  const response = await fetch(url, { method: "POST", headers: { authorization: signature }, body });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "OK");
  assert.equal(rows.length, 0);
  releaseWrite();
  const waitUntil = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i += 1) await delay(10);
    assert.ok(condition(), "Xử lý nền phải hoàn tất trong thời gian kiểm thử");
  };
  await waitUntil(() => rows.length === 1);
  assert.equal(rows[0].orderKey, "123:ABC");
  assert.equal(rows[0].state, "pending");
  assert.deepEqual(oldWebhook.getShopeeWebhookStats(), webhook.getShopeeWebhookStats());
  // HMAC sai vẫn tiếp tục như trước; refactor không sửa chính sách xác thực.
  await fetch(url, { method: "POST", body });
  await waitUntil(() => rows.length === 2);
  failQueue = true;
  assert.equal((await fetch(url, { method: "POST", body })).status, 200);
  await waitUntil(() => overflow === 1);
});

test("createProduct bỏ qua đọc inventory khi được yêu cầu nhưng giữ tương thích mặc định", async () => {
  let upsertCalls = 0;
  let cacheCalls = 0;
  initProductsController({
    searchProductsFromStore: async () => [],
    upsertProductsToStoreAsync: async () => { upsertCalls += 1; },
    loadLocalInventoryCache: async () => {
      cacheCalls += 1;
      return { products: [{ id: "cached-1" }], listings: [], updatedAt: "cached-at" };
    },
  });

  const invoke = async (body) => {
    const result = {};
    const res = {
      status(code) { result.status = code; return this; },
      json(payload) { result.body = payload; return payload; },
    };
    await createProduct({ body }, res);
    return result;
  };

  const fast = await invoke({ title: "Mic nhanh", sku: "FAST-1", includeInventory: false });
  assert.equal(fast.status, 201);
  assert.equal(fast.body.success, true);
  assert.equal(fast.body.product.sku, "FAST-1");
  assert.equal("localInventory" in fast.body, false);
  assert.equal("cacheUpdatedAt" in fast.body, false);
  assert.equal(cacheCalls, 0);
  assert.equal(upsertCalls, 1);

  const legacy = await invoke({ title: "Mic cũ", sku: "LEGACY-1" });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.body.localInventory[0].id, "cached-1");
  assert.equal(legacy.body.cacheUpdatedAt, "cached-at");
  assert.equal(cacheCalls, 1);

  const stringFlag = await invoke({ title: "Mic chuỗi", sku: "STRING-1", includeInventory: "false" });
  assert.equal(stringFlag.status, 201);
  assert.equal(stringFlag.body.localInventory[0].id, "cached-1");
  assert.equal(cacheCalls, 2);
});

test('Kho gốc tìm SKU trùng ngoài trang và chỉ xóa đúng bản ghi', async () => {
  const { findInventorySkuDuplicates, planInventoryRowDelete, planInventorySkuDuplicateCleanup } = await import('../utils/inventorySkuDuplicates.js');
  const first = { id: 'p1', title: 'Cùng tên', children: [{ id: 'c1', sku: ' BT440 ', stock: 4 }, { id: 'keep', sku: 'KHAC', stock: 7 }] };
  const second = { id: 'p2', title: 'Cùng tên', children_models: [{ id: 'c2', sku: 'bt440', stock: 9 }] };
  const rows = [first, ...Array.from({ length: 50 }, (_, i) => ({ id: `row-${i}`, title: 'Cùng tên', sku: '' })), second];
  assert.deepEqual(findInventorySkuDuplicates(rows).map(({ sku, rows }) => [sku, rows.map(row => row.id)]), [['bt440', ['c1', 'c2']]]);
  const result = planInventoryRowDelete(rows, { id: 'c1', parentId: 'p1', expectedSku: 'bt440', removesParent: false });
  assert.equal(result.status, 200);
  assert.equal(result.before, first);
  assert.deepEqual(result.next.children, [first.children[1]]);
  assert.equal(result.next.stock, 7);
  assert.deepEqual(findInventorySkuDuplicates([result.next, second]), []);
  assert.equal(second.children_models[0].id, 'c2');
  assert.equal(planInventoryRowDelete([first, { ...second, children_models: [{ id: 'c1', sku: 'bt440' }] }], { id: 'c1', parentId: 'p1' }).status, 409);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c1', parentId: 'p1', expectedSku: 'SKU-CŨ' }).status, 409);
  assert.equal(planInventoryRowDelete([first, { ...first }], { id: 'p1', parentId: null }).status, 409);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c2', parentId: 'p2', removesParent: false }).status, 409);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c2', parentId: 'p2', removesParent: true }).next, null);
  const cleanupWithParent = planInventorySkuDuplicateCleanup([
    { id: 'standalone', sku: 'bt440' },
    { id: 'parent', children: [{ id: 'nested', sku: 'BT440' }] },
  ], ' BT440 ');
  assert.deepEqual(cleanupWithParent.targets.map(({ id }) => id), ['standalone']);
  const cleanupStandaloneOnly = planInventorySkuDuplicateCleanup([
    { id: 'one', sku: 'DUP' },
    { id: 'two', sku: 'dup' },
  ], 'dup');
  assert.deepEqual(cleanupStandaloneOnly.targets.map(({ id }) => id), ['two']);
  const cleanupMirror = planInventorySkuDuplicateCleanup([
    { id: 'standalone-mirror', sku: 'MIRROR' },
    { id: 'parent-mirror', children: [{ id: 'nested-mirror', sku: 'mirror' }], children_models: [{ id: 'nested-mirror', sku: 'MIRROR' }] },
  ], 'mirror');
  assert.deepEqual(cleanupMirror.targets.map(({ id }) => id), ['standalone-mirror']);
  const mirrored = { ...first, children_models: [{ id: 'c1', sku: 'bt440' }] };
  const mirroredResult = planInventoryRowDelete([mirrored, second], { id: 'c1', parentId: 'p1', expectedSku: 'bt440', removesParent: false });
  assert.equal(mirroredResult.status, 200);
  assert.deepEqual(mirroredResult.next.children_models, []);
  assert.deepEqual(mirroredResult.next.children, [first.children[1]]);
  const mixed = { id: 'mixed', children: [{ id: 'a', sku: 'bt440' }], children_models: [{ id: 'b', sku: 'KHAC' }] };
  assert.equal(findInventorySkuDuplicates([mixed, second])[0].rows[0].removesParent, false);
  assert.equal(planInventoryRowDelete([mixed, second], { id: 'a', parentId: 'mixed', removesParent: false }).status, 200);
});

test('Dọn toàn Kho gốc xử lý 1.000 nhóm và giữ bản ghi được bảo vệ', async () => {
  const { planBulkInventorySkuCleanup } = await import('../utils/inventorySkuDuplicates.js');
  const rows = Array.from({ length: 1000 }, (_, i) => [
    { id: `keep-${i}`, sku: ` SKU-${i} `, title: 'Sản phẩm', stock: i === 1 ? 4 : 0 },
    { id: `extra-${i}`, sku: `sku-${i}`, title: i === 2 ? 'Tên khác' : 'Sản phẩm', stock: 0 },
  ]).flat();
  rows.push({ id: 'parent', children: [{ id: 'extra-3', sku: 'VARIANT' }] });
  const result = planBulkInventorySkuCleanup(rows, new Set(['extra-0', 'keep-0']));
  assert.equal(result.totalGroups, 1000);
  assert.equal(result.targets.length, 997);
  assert.equal(result.remainingGroups, 3);
  assert.ok(result.targets.includes('extra-1'));
  assert.ok(result.targets.includes('extra-999'));
  for (const id of ['extra-0', 'extra-2', 'extra-3', 'keep-1']) assert.ok(!result.targets.includes(id));
});

test('Dọn toàn kho theo phạm vi độc lập giữ một bản chính và bỏ qua sản phẩm cha', async () => {
  const { planBulkInventorySkuCleanup } = await import('../utils/inventorySkuDuplicates.js');
  const result = planBulkInventorySkuCleanup([
    { id: 'main', sku: 'SKU-1', stock: 0, title: 'Chính' },
    { id: 'extra-a', sku: 'sku-1', stock: 0, title: 'Dư A' },
    { id: 'extra-b', sku: ' SKU-1 ', stock: 0, title: 'Dư B' },
    { id: 'parent', sku: 'SKU-1', children: [{ id: 'child', sku: 'SKU-1' }] },
  ], new Set(), new Set(), 'all-standalone-duplicates');
  assert.deepEqual(result.targets, ['extra-a', 'extra-b']);

  const protectedResult = planBulkInventorySkuCleanup([
    { id: 'main', sku: 'SKU-2', stock: 0 },
    { id: 'extra', sku: 'sku-2', stock: 0, linkedProductId: 'marketplace-1' },
  ], new Set(), new Set(), 'all-standalone-duplicates');
  assert.deepEqual(protectedResult.targets, []);
});

test('Dọn toàn kho giữ biến thể Shopee và chỉ xóa dòng đứng riêng tương đương', async () => {
  const { planBulkInventorySkuCleanup } = await import('../utils/inventorySkuDuplicates.js');
  const id = 'shopee-item-3614105760-model-176084072095';
  const variant = { id, sku: 'SKU A', title: 'Dây điện - Đỏ', stock: 4, sellingPrice: 3000, importPrice: 1000 };
  const root = { ...variant, sku: ' sku  a ', title: 'Dây điện đỏ 1 mm', lastSynced: '2026-12-16' };
  const parent = { id: 'shopee-item-3614105760', children: [variant], children_models: [{ ...variant }] };
  const preview = (rows, pos = new Set()) => planBulkInventorySkuCleanup(rows, new Set([id]), pos);
  assert.deepEqual(preview([root, parent]), {
    targets: [id], totalGroups: 1, remainingGroups: 0,
    blocked: { identity: 0, pos: 0, stockOrPrice: 0, differentData: 0, other: 0 },
  });
  const different = preview([{ ...root, description: 'Mô tả riêng' }, parent]);
  assert.deepEqual(different.targets, []);
  assert.equal(different.blocked.differentData, 1);
  assert.deepEqual(preview([parent, root]).targets, [id]);
  assert.deepEqual(preview([root, parent], new Set([id])).targets, []);
  assert.deepEqual(preview([root, root, parent]).targets, []);
  assert.deepEqual(preview([root, { ...parent, id: 'other' }]).targets, []);
  assert.deepEqual(preview([root, { ...parent, children_models: [{ ...variant, sku: 'OTHER' }] }]).targets, []);
  assert.deepEqual(preview([root, { ...parent, children_models: [{ ...variant, stock: 1 }] }]).targets, []);
  assert.deepEqual(preview([{ ...root, sellingPrice: 2000 }, parent]).targets, []);
  assert.deepEqual(preview([{ ...root, stock: undefined }, parent]).targets, []);
});

test('Xóa SKU theo lựa chọn xử lý 1.317 nhóm dù khác tồn, giá hoặc dữ liệu', async () => {
  const { planInventoryDuplicateSelection: plan } = await import('../utils/inventorySkuDuplicates.js');
  const products = Array.from({ length: 1317 }, (_, i) => [
    { id: `keep-${i}`, sku: `SKU-${i}`, stock: 3, sellingPrice: 200 },
    { id: `extra-${i}`, sku: `sku-${i}`, stock: 8, sellingPrice: 100, description: 'Thông tin riêng' },
  ]).flat();
  const targets = plan(products, null, new Set(), new Set()).targets;
  assert.equal(targets.length, 1317);
  const chosen = plan(products, targets, new Set(), new Set(['extra-0']));
  assert.equal(chosen.status, 200);
  assert.equal(chosen.originals.length, 1317);
  assert.deepEqual(chosen.next, products.filter((p) => p.id.startsWith('keep-')));
  const first = chosen.review.find((group) => group.sku === 'sku-0');
  assert.equal(first.chosen[0].stock, 8);
  assert.equal(first.chosen[0].mappingRisk, true);
  assert.equal(first.kept[0].stock, 3);
  assert.equal(plan(products, targets, new Set(['extra-999']), new Set()).status, 409);
  assert.equal(plan(products, [...targets, { id: 'keep-0', sku: 'SKU-0', parentId: null }], new Set(), new Set()).status, 409);
});

test('Xóa SKU theo lựa chọn phân biệt root Shopee, xử lý mirror và giữ biến thể cuối', async () => {
  const { planInventoryDuplicateSelection: plan } = await import('../utils/inventorySkuDuplicates.js');
  const variant = { id: 'shopee-item-10-model-20', sku: 'A', stock: 3 };
  const other = { id: 'other', sku: 'B', stock: 11 };
  const parent = { id: 'shopee-item-10', children: [variant, other], children_models: [{ ...variant }, { ...other }] };
  const root = { ...variant, stock: 9, description: 'Khác dữ liệu' };
  const target = { id: root.id, sku: 'A', parentId: null };
  const selected = plan([root, parent], [target], new Set(), new Set([root.id]));
  assert.deepEqual(selected.next, [parent]);
  assert.equal(selected.review[0].chosen[0].mappingRisk, false);
  assert.equal(plan([root, parent], [{ ...target, parentId: parent.id }], new Set(), new Set()).status, 409);
  const keeper = { id: 'keep-a', sku: 'A' };
  const edited = plan([keeper, parent], [{ ...target, parentId: parent.id }], new Set(), new Set());
  assert.deepEqual(edited.next, [keeper, { ...parent, stock: 11, children: [other], children_models: [other] }]);
  assert.deepEqual(edited.originals, [{ index: 1, product: parent }]);
  assert.equal(plan([keeper, { id: 'keep-b', sku: 'B' }, parent], [
    { ...target, parentId: parent.id }, { id: other.id, sku: 'B', parentId: parent.id },
  ], new Set(), new Set()).status, 409);
});

test('Kho gốc phân trang hơn 2.000 kết quả, kể cả một SKU kéo dài nhiều trang', async () => {
  const { findInventorySkuDuplicates, paginateInventorySkuDuplicates } = await import('../utils/inventorySkuDuplicates.js');
  const records = Array.from({ length: 2002 }, (_, i) => ({ id: `row-${i}`, sku: i < 2000 ? 'SKU-A' : 'SKU-B' }));
  const groups = findInventorySkuDuplicates(records);
  const first = paginateInventorySkuDuplicates(groups, 1);
  assert.equal(first.totalRows, 2002);
  assert.equal(first.totalGroups, 2);
  assert.equal(first.totalPages, 21);
  assert.equal(first.groups[0].totalRows, 2000);
  assert.equal(first.groups[0].rows.length, 100);
  assert.equal(paginateInventorySkuDuplicates(groups, 2).groups[0].rows[0].id, 'row-100');
  const last = paginateInventorySkuDuplicates(groups, 25);
  assert.equal(last.page, 21);
  assert.deepEqual(last.groups[0].rows.map(({ id }) => id), ['row-2000', 'row-2001']);
});

test('Kho gốc không báo xóa thành công nếu nguồn lưu trữ vẫn thấy bản ghi', async () => {
  let storageStatus = 503;
  initProductsController({ mutateInventoryRowInStore: async () => storageStatus });
  const invoke = async () => {
    const result = { status: 200 };
    await deleteProduct({ params: { id: 'row-1' }, body: { parentId: null } }, {
      status(code) { result.status = code; return this; },
      json(body) { result.body = body; return body; },
    });
    return result;
  };
  const unconfirmed = await invoke();
  assert.equal(unconfirmed.status, 503);
  assert.match(unconfirmed.body.message, /vẫn xuất hiện/);
  assert.notEqual(unconfirmed.body.success, true);

  storageStatus = 200;
  assert.deepEqual(await invoke(), { status: 200, body: { success: true, deleted: 'row-1' } });
});

test('controller accepts a fresh-at-arrival queued push after 20 minutes, but rejects an old direct push', async () => {
  const oldDb = mongoose.connection.db;
  const oldState = mongoose.connection.readyState;
  mongoose.connection.db = { collection: () => ({
    findOne: async () => null, insertOne: async () => {}, deleteOne: async () => {},
  }) };
  mongoose.connection.readyState = 1;
  const previous = process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED;
  process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED = '0';
  try {
    const receivedAt = new Date(Date.now() - 20 * 60_000);
    const payload = { shop_id: '123', data: { ordersn: 'WAITED', update_time: Math.floor(receivedAt.getTime() / 1000) } };
    await webhookObservation.run({ receivedAt }, () => processShopeeWebhookPayload(payload));
    await assert.rejects(processShopeeWebhookPayload(payload), /stale_webhook_event/);
  } finally {
    mongoose.connection.db = oldDb;
    mongoose.connection.readyState = oldState;
    if (previous == null) delete process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED;
    else process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED = previous;
  }
});
