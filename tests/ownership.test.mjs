// 租户维度的预留位。
//
// 这一步**不实现多租户**，只做一件事：把「谁」这个维度的位置留出来，
// 并且让「列全部」在结构上不可能忘记过滤。
//
// 为什么现在做而不是将来做：将来补的时候，贵的不是数据结构（那个好改），
// 是**每一处访问都要回头加过滤，且漏一处就是泄漏**。
// 让列表函数在缺 ownerId 时直接抛，就把「忘记过滤」从一个需要人记住的纪律，
// 变成一个调不通的调用——这和门禁「不通过就不产出图解」是同一种做法。

import assert from "node:assert/strict";
import test from "node:test";

import {
  LOCAL_OWNER_ID,
  OwnershipError,
  assertOwnerId,
  ownerOf,
  sameOwner
} from "../src/ownership.mjs";

test("本机模式有一个固定的 owner，它是合法的 owner 标识", () => {
  assert.equal(typeof LOCAL_OWNER_ID, "string");
  assert.doesNotThrow(() => assertOwnerId(LOCAL_OWNER_ID));
});

test("**缺 ownerId 就抛**——列表函数没有「不过滤」这个选项", () => {
  for (const bad of [undefined, null, "", "   "]) {
    assert.throws(() => assertOwnerId(bad), OwnershipError, `${JSON.stringify(bad)} 应该被拒`);
  }
});

test("老数据没有 ownerId：本机模式归本机 owner，多租户模式一律拒绝", () => {
  const legacy = { id: "x" };
  // 本机模式下这不是猜：这些数据是单用户本机应用写的，只可能是他的。
  assert.equal(ownerOf(legacy, { mode: "single" }), LOCAL_OWNER_ID);
  // 但多租户一旦为真，「没写 owner」就必须是错误，绝不能默认给谁。
  // assert.throws 的返回值是 undefined，拿不到异常对象，所以用校验函数形态断言 code。
  assert.throws(() => ownerOf(legacy, { mode: "multi" }), (error) => {
    assert.ok(error instanceof OwnershipError);
    assert.equal(error.code, "OWNER_MISSING");
    return true;
  });
});

test("写了 ownerId 的记录，两种模式下都照它说的算", () => {
  const record = { id: "x", ownerId: "alice" };
  assert.equal(ownerOf(record, { mode: "single" }), "alice");
  assert.equal(ownerOf(record, { mode: "multi" }), "alice");
});

test("归属比对：老数据在本机模式下属于本机 owner，多租户模式下不属于任何人", () => {
  assert.equal(sameOwner({ id: "x" }, LOCAL_OWNER_ID, { mode: "single" }), true);
  assert.equal(sameOwner({ id: "x" }, "alice", { mode: "single" }), false);
  assert.equal(sameOwner({ id: "x" }, "alice", { mode: "multi" }), false, "多租户下老数据不归任何人");
  assert.equal(sameOwner({ ownerId: "alice" }, "alice", { mode: "multi" }), true);
});
