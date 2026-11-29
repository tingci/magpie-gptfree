import { strict as assert } from "node:assert";
import { test } from "node:test";

import { __internal, fetchImageFromUrl, MAX_URL_BYTES, UrlFetchError } from "../lib/image-url.mjs";

const { isBlockedAddress, validateUrl } = __internal;

test("private, loopback, link-local and reserved addresses are refused", () => {
  const blocked = [
    "127.0.0.1", "127.1.2.3", "10.0.0.1", "10.255.255.255",
    "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
    "169.254.169.254", // cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1",
    "not-an-ip", "",
  ];
  for (const address of blocked) {
    assert.equal(isBlockedAddress(address), true, `${address} must be blocked`);
  }
});

test("public addresses are allowed", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700::1111"]) {
    assert.equal(isBlockedAddress(address), false, `${address} must be allowed`);
  }
});

test("URL validation rejects non-http schemes and embedded credentials", () => {
  for (const bad of ["file:///etc/passwd", "ftp://x/y", "javascript:alert(1)", "data:image/png;base64,AA"]) {
    assert.throws(() => validateUrl(bad), (err) => err instanceof UrlFetchError, `should reject ${bad}`);
  }
  assert.throws(() => validateUrl("http://user:pass@example.com/a.png"), /账号密码/);
  assert.equal(validateUrl("https://example.com/a.png").hostname, "example.com");
  // `https:///nohost` is normalised by URL into `https://nohost/`; it is a real
  // hostname afterwards, so it is accepted and then range-checked like any other.
  assert.equal(validateUrl("https:///nohost").hostname, "nohost");
});

test("a hostname resolving to a private address is refused before any connection", async () => {
  await assert.rejects(
    fetchImageFromUrl("http://internal.example/logo.png", {
      resolve: async () => [{ address: "10.0.0.5", family: 4 }],
    }),
    (err) => err instanceof UrlFetchError && /内网|保留/.test(err.message),
  );
});

test("one bad address among several is enough to refuse the host", async () => {
  // A mixed answer must not be "mostly fine": taking the public one would let a
  // host keep a private target in its rotation.
  await assert.rejects(
    fetchImageFromUrl("http://mixed.example/a.png", {
      resolve: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    }),
    (err) => err instanceof UrlFetchError,
  );
});

test("a literal private address is refused without consulting DNS", async () => {
  let resolved = false;
  await assert.rejects(
    fetchImageFromUrl("http://127.0.0.1:8080/x.png", {
      resolve: async () => { resolved = true; return [{ address: "127.0.0.1", family: 4 }]; },
    }),
    (err) => err instanceof UrlFetchError && /内网|保留/.test(err.message),
  );
  assert.equal(resolved, false, "a literal address needs no resolver call");
});

test("a redirect towards a private address is refused at that hop", async () => {
  const answers = [
    [{ address: "93.184.216.34", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
  ];
  let calls = 0;
  await assert.rejects(
    fetchImageFromUrl("https://example.com/start.png", {
      resolve: async () => answers[Math.min(calls++, answers.length - 1)],
    }),
    (err) => err instanceof UrlFetchError,
  );
});

test("an unresolvable host fails as a request error, not a crash", async () => {
  await assert.rejects(
    fetchImageFromUrl("https://nope.invalid/a.png", {
      resolve: async () => { throw new Error("ENOTFOUND"); },
    }),
    (err) => err instanceof UrlFetchError && /解析/.test(err.message),
  );
});

test("the size ceiling is a real limit, not a placeholder", () => {
  assert.equal(MAX_URL_BYTES, 10 * 1024 * 1024);
});
