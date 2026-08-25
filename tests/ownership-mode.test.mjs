// 租户模式的解析，以及「两种 null」在归属上的区分。
//
// 与 ownership.test.mjs 分开一个文件：那份守的是「缺 ownerId 就抛」这条主契约，
// 这份守的是两条更容易被顺手糊掉的边界——
// 一是模式只能从环境变量显式翻译一次（不认识的值要报错，不能悄悄当成 single），
// 二是「字段缺失＝不知道」和「显式 null＝不属于任何人」必须有不同的行为，
// 这个项目为把两种 null 混成一个栽过跟头。

import assert from "node:assert/strict";
import test from "node:test";

import {
  LOCAL_OWNER_ID,
  OwnershipError,
  classifyOwnership,
  ownerOf,
  resolveOwnershipMode,
  sameOwner
} from "../src/ownership.mjs";

test("不设租户环境变量时是本机单用户模式——这是既有行为的默认值", () => {
  assert.equal(resolveOwnershipMode({}), "single");
  assert.equal(resolveOwnershipMode({ CROCHETGEN_TENANCY: "" }), "single");
  assert.equal(resolveOwnershipMode({ CROCHETGEN_TENANCY: "   " }), "single");
  assert.equal(resolveOwnershipMode(undefined), "single");
});

test("只有显式写 multi 才是多租户，大小写与空白不算写错", () => {
  assert.equal(resolveOwnershipMode({ CROCHETGEN_TENANCY: "multi" }), "multi");
  assert.equal(resolveOwnershipMode({ CROCHETGEN_TENANCY: " MULTI " }), "multi");
  assert.equal(resolveOwnershipMode({ CROCHETGEN_TENANCY: "single" }), "single");
});

test("**认不出的租户模式要报错**——不能悄悄退回单用户，那等于关掉隔离", () => {
  for (const bad of ["mutli", "true", "1", "off"]) {
    assert.throws(
      () => resolveOwnershipMode({ CROCHETGEN_TENANCY: bad }),
      (error) => {
        assert.ok(error instanceof OwnershipError, `${bad} 应该抛 OwnershipError`);
        assert.equal(error.code, "TENANCY_MODE_INVALID");
        assert.match(error.message, /CROCHETGEN_TENANCY/);
        return true;
      }
    );
  }
});

test("**两种 null 不是一回事**：字段缺失是「不知道」，显式 null 是「不属于任何人」", () => {
  const unknown = { id: "x" };
  const nobody = { id: "x", ownerId: null };

  // 不知道：本机模式下可以断定就是本机用户的（这台机器只有他）。
  assert.equal(ownerOf(unknown, { mode: "single" }), LOCAL_OWNER_ID);
  // 不属于任何人：本机模式下也不归本机用户，否则两种 null 就被抹平了。
  assert.throws(
    () => ownerOf(nobody, { mode: "single" }),
    (error) => {
      assert.equal(error.code, "OWNER_NOT_APPLICABLE");
      return true;
    }
  );
  assert.equal(sameOwner(nobody, LOCAL_OWNER_ID, { mode: "single" }), false);
  assert.equal(sameOwner(nobody, "alice", { mode: "multi" }), false);
});

test("归属分类给出的是带标签的三态，供列表把缺归属的记录指名报出来", () => {
  assert.deepEqual(classifyOwnership({ id: "x" }), { kind: "unknown", ownerId: null });
  assert.deepEqual(classifyOwnership({ ownerId: null }), { kind: "none", ownerId: null });
  assert.deepEqual(classifyOwnership({ ownerId: "alice" }), { kind: "owner", ownerId: "alice" });
});

test("ownerId 写成非字符串是数据坏了，要报错而不是硬转成字符串", () => {
  for (const bad of [42, {}, [], true]) {
    assert.throws(
      () => classifyOwnership({ ownerId: bad }),
      (error) => {
        assert.equal(error.code, "OWNER_ID_INVALID");
        return true;
      }
    );
  }
});

test("本机模式写下的记录，切到多租户后不会变成任何人的", () => {
  const local = { ownerId: LOCAL_OWNER_ID };
  assert.equal(sameOwner(local, LOCAL_OWNER_ID, { mode: "single" }), true);
  assert.equal(sameOwner(local, "alice", { mode: "multi" }), false);
});

test("模式本身也不许缺——ownerOf 不猜模式", () => {
  assert.throws(
    () => ownerOf({ ownerId: "alice" }, {}),
    (error) => {
      assert.equal(error.code, "TENANCY_MODE_INVALID");
      return true;
    }
  );
});
