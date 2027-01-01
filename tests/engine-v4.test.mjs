import test from "node:test";
import assert from "node:assert/strict";
import { textCandidates } from "../src/lib/engine/helpers.ts";
import { isLinkhubCandidateUrl } from "../src/lib/engine/modules-deep.ts";
import { DOWNLOADABLE_PACKS } from "../src/lib/engine/downloadable-packs.ts";
import { MODULES } from "../src/lib/engine/registry.ts";
import { euclideanDistance128, evaluateFaceMatch } from "../src/lib/engine/face-engine.ts";

test("v4: textCandidates recovers malformed https/domain and bare parenthesized custom domains", () => {
  const bioTg = "للتواصل وطلب الخدمات https/ant.gav.ac او عبر @ksahack01bot";
  const candsTg = textCandidates(bioTg, 88, "self", "سيرة تيليجرام");
  assert.ok(
    candsTg.some((c) => c.value.includes("ant.gav.ac")),
    `Expected ant.gav.ac in candidates, got: ${JSON.stringify(candsTg.map((c) => c.value))}`,
  );

  const bioTt = "ابو نواف للخدمات السيبرانية (ant.xo.je) للتواصل واتساب";
  const candsTt = textCandidates(bioTt, 88, "self", "سيرة تيك توك");
  assert.ok(
    candsTt.some((c) => c.value.includes("ant.xo.je")),
    `Expected ant.xo.je in candidates, got: ${JSON.stringify(candsTt.map((c) => c.value))}`,
  );
});

test("v4: isLinkhubCandidateUrl detects custom /accounts and /links identity pages", () => {
  assert.equal(isLinkhubCandidateUrl("https://elias0878.github.io/accounts/"), true);
  assert.equal(isLinkhubCandidateUrl("https://linktr.ee/someone"), true);
  assert.equal(isLinkhubCandidateUrl("https://example.com/blog/post-1"), false);
});

test("v4: registry includes face_intel and all 10 zero-bloat downloadable packs", () => {
  assert.equal(DOWNLOADABLE_PACKS.length, 10);
  const modIds = new Set(MODULES.map((m) => m.id));
  assert.equal(modIds.has("face_intel"), true);
  for (const p of DOWNLOADABLE_PACKS) {
    assert.equal(modIds.has(p.id), true, `Missing downloadable pack ${p.id} in MODULES`);
  }
});

test("v4: 128D face Euclidean distance & similarity calibration", () => {
  const v1 = new Array(128).fill(0.08);
  const v2 = new Array(128).fill(0.08);
  assert.equal(euclideanDistance128(v1, v2), 0);
  const exact = evaluateFaceMatch(v1, v2);
  assert.equal(exact.matched, true);
  assert.ok(exact.similarityPct >= 99);
  const vFar = new Array(128).fill(-0.08);
  const diff = evaluateFaceMatch(v1, vFar);
  assert.equal(diff.matched, false);
});
