import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMeta, encodeMeta, isVmNameOf, type Meta, sanitize, templateVmName, vmName, workdir } from "../src/names.ts";

test("sanitize keeps DNS-label-safe names", () => {
  assert.equal(sanitize("My Feature_Branch!"), "my-feature-branch");
  assert.equal(sanitize("--42abc--"), "abc");
  assert.equal(sanitize("___"), "sbx");
  assert.equal(sanitize("a".repeat(80)).length, 40);
  assert.equal(sanitize(`${"a".repeat(39)}-b`), "a".repeat(39));
});

test("vm names carry a 6-hex suffix inside a DNS label", () => {
  const name = vmName("Fix Login");
  assert.match(name, /^fix-login-[0-9a-f]{6}$/);
  assert.ok(isVmNameOf(name, "fix-login"));
  assert.ok(!isVmNameOf(name, "fix"));
  assert.ok(!isVmNameOf("fix-login-xyz123", "fix-login"));
  assert.ok(vmName("x".repeat(100)).length <= 63);
  assert.match(templateVmName("Agent"), /^sbx-tpl-agent-[0-9a-f]{6}$/);
});

test("the comment is a versioned key=value list", () => {
  assert.equal(
    encodeMeta({ n: "probe", k: "dev", p: true, r: "noghartt/nixcfg", b: "feat/x%y", u: "2026-11-28" }),
    "sbx1;n=probe;k=dev;p=1;u=2026-11-28;r=noghartt%2Fnixcfg;b=feat%2Fx%25y",
  );
  assert.equal(encodeMeta({ k: "dev", t: true, h: "abc", keep: false }), "sbx1;k=dev;t=1;h=abc");
  assert.equal(encodeMeta({ n: "a", keep: true }), "sbx1;n=a;keep=1");
  assert.deepEqual(decodeMeta("sbx1;k=dev;n=probe;p=1;r=noghartt%2Fnixcfg;b=feat%2Fx%25y;u=2026-11-28"), {
    k: "dev",
    n: "probe",
    p: true,
    r: "noghartt/nixcfg",
    b: "feat/x%y",
    u: "2026-11-28",
  });
});

const hostile = [
  "fix;b=main",
  "a=b=c",
  "100%",
  "%2F",
  "it's",
  'say "hi"',
  "<script>&amp;",
  "back`tick`",
  "with spaces and\ttabs",
  "ü/分/🚀",
  "!*()~'",
];

test("hostile values round-trip and never put a forbidden character in the comment", () => {
  for (const value of hostile) {
    const meta: Meta = { n: "x", k: "dev", r: value, b: value, s: "c".repeat(40), u: "2025-01-02" };
    const text = encodeMeta(meta);
    assert.doesNotMatch(text, /[<>&"'`\s]/, text);
    assert.equal(text.split(";").length, 7, text);
    for (const field of text.split(";").slice(1)) assert.equal(field.split("=").length, 2, field);
    assert.deepEqual(decodeMeta(text), meta, value);
  }
});

test("metadata fits exe.dev's 200-byte comment, dropping the checkout first", () => {
  const long = encodeMeta({ n: "x".repeat(40), k: "dev", keep: true, r: "o/" + "r".repeat(150), b: "b".repeat(150), s: "c".repeat(40), u: "2025-01-02" });
  assert.ok(Buffer.byteLength(long) <= 200);
  const back = decodeMeta(long);
  assert.deepEqual([back.n, back.k, back.keep, back.u, back.s, back.b], ["x".repeat(40), "dev", true, "2025-01-02", undefined, undefined]);
  // Encoding inflates: 60 three-byte characters are 540 bytes of %XX.
  const wide = decodeMeta(encodeMeta({ n: "x", k: "dev", r: "o/r", b: "分".repeat(60), s: "c".repeat(40) }));
  assert.deepEqual([wide.r, wide.b, wide.s], ["o/r", undefined, undefined]);
  assert.throws(() => encodeMeta({ n: "x", k: "k".repeat(200) }), /comment limit/);
});

test("empty, foreign, legacy and malformed comments hold no metadata", () => {
  assert.deepEqual(decodeMeta(undefined), {});
  assert.deepEqual(decodeMeta(""), {});
  assert.deepEqual(decodeMeta("not json"), {});
  assert.deepEqual(decodeMeta('{"r":"owner/repo","u":"2025-01-02"}'), {});
  assert.deepEqual(decodeMeta("sbx2;n=a"), {});
  assert.deepEqual(decodeMeta("sbx1"), {});
  assert.deepEqual(decodeMeta("sbx1;n=a;b=%E0%A4%A;junk;zz=1;p=yes;keep=1"), { n: "a", keep: true });
});

test("workdir is the repository's directory name", () => {
  assert.equal(workdir("noghartt/nixcfg"), "nixcfg");
  assert.equal(workdir("/home/me/My Repo/"), "My-Repo");
  assert.equal(workdir("owner/thing.git"), "thing");
  assert.equal(workdir(".."), "repo");
});
