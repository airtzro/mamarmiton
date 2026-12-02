import test from "node:test";
import assert from "node:assert/strict";
import { qrMatrix, qrPath, versionFor } from "../../mamarmiton_server/web/qr.js";
import { inviteFromHash, inviteLink, inviteMessage, normalizeInviteCode } from "../../mamarmiton_server/web/invitelink.js";

// Reference matrices made with libqrencode ("qrencode -l M -t ASCII"), for texts where it picks the same mask.
// Every other text was checked by decoding the SVG with zbarimg when this encoder was written.
const REFERENCE = {
  "A": [
    "111111101101001111111",
    "100000100110001000001",
    "101110100111101011101",
    "101110101110001011101",
    "101110101110101011101",
    "100000101111001000001",
    "111111101010101111111",
    "000000001011100000000",
    "100010111001011111001",
    "001010001001100101011",
    "111101100011001111100",
    "111000010100011010110",
    "111011111000111000111",
    "000000001010111000111",
    "111111101100110000010",
    "100000100111100101010",
    "101110101111001111111",
    "101110100101100101011",
    "101110100001001111100",
    "100000100100011010100",
    "111111101010111000101"
  ],
  "https://mamarmiton.duckdns.org:51820/#/invitation/ABCD-EFGH-JKLM-NPQR": [
    "1111111001001100011010100001101111111",
    "1000001000101000001100101011101000001",
    "1011101011001101101111001000101011101",
    "1011101011010011011110101111101011101",
    "1011101011110101100101110100101011101",
    "1000001011000111101011001001101000001",
    "1111111010101010101010101010101111111",
    "0000000011000001000001100001000000000",
    "1011111000110001001011100100001111100",
    "0001100010000101100001100101101101010",
    "0101011111100010011010001111010100011",
    "1001000100010010101001110010111000001",
    "0110001010001000111010011111011010111",
    "0101010011100100110101010100100100000",
    "0001001110100111010010000011101111011",
    "0010000010100000111011011011100110001",
    "0000101100111000100001011010011000111",
    "0001000111000001001010000101101100010",
    "0111011011110001101100100111101111011",
    "1100000010011111001111000001111110001",
    "1100101000001111011110111101011011100",
    "0010100010111110101100010100100001010",
    "1000001100101101101000100101001111011",
    "0111010111111101000100011000010110011",
    "1001001000100110001111101011011010100",
    "1011110011011011110000011101101001100",
    "1011101010111010010010100111110010011",
    "1010100110100000100001100001111110011",
    "1000111000010100011010111110111111111",
    "0000000010111110111101110100100011000",
    "1111111000000011110011000100101010111",
    "1000001011010010111111100010100011000",
    "1011101011111000100001001011111110111",
    "1011101010010111001011100000011010101",
    "1011101011001001111100001011000000111",
    "1000001001001011000111000001111010001",
    "1111111010100111011100110111001011111"
  ],
  "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy": [
    "11111110011011110001101101101101101111111",
    "10000010001011111010110000011010101000001",
    "10111010101101000000011010110000001011101",
    "10111010101100001011101101101101101011101",
    "10111010111011010101101101101101101011101",
    "10000010100011011010110000011010101000001",
    "11111110101010101010101010101010101111111",
    "00000000101101100000011010110000000000000",
    "10111110011100001101101101101101101111100",
    "01111101000101100101101101101101101110101",
    "00011110001011111010110000011010111111000",
    "11111101000110111000011010110000000001000",
    "01101011101101111101001101101101100101111",
    "11111001000001101100101101101101101110101",
    "01010110001101110011010000011010111111000",
    "10110101000110101001111010110000000001000",
    "10111111101101100101101101101101100101111",
    "01100100010100101101101101101101101110101",
    "10110111010000110100110000011010111111000",
    "11011001010011011110011010110000000001000",
    "11010111000000100001110101101101100101111",
    "01100100001100101111100101101101101110101",
    "10000111001000110010110000011010111111000",
    "11101001000010011000011010110000000001010",
    "11110111111011000101101101101101100101100",
    "11001100101110001101101101101101101110101",
    "11100011010000011010110000011010111111000",
    "10100100011111100000011010110000000001000",
    "11110010100010001101101101101101100101111",
    "11000100101110110100001101101101101110101",
    "10101011010100001010110000011010111111000",
    "10100100011001111000011010110000000001000",
    "10100110100000011100101101101101111111111",
    "00000000101111101001101101101101100010101",
    "11111110011001101010101000011011101011000",
    "10000010101100111000000010110001100011000",
    "10111010101000101011111101101100111111111",
    "10111010111111101001100101101101000100111",
    "10111010110000001100110000011010101111000",
    "10000010000101011110011010110001111111010",
    "11111110110010101001101101101101000001100"
  ]
};

test("the QR matrix matches libqrencode module for module", () => {
  for (const [text, rows] of Object.entries(REFERENCE)) {
    const got = qrMatrix(text).map((row) => row.map((d) => (d ? "1" : "0")).join(""));
    assert.deepEqual(got, rows, text);
  }
});

test("picks the smallest version that fits, up to version 10", () => {
  assert.equal(versionFor(1), 1);
  assert.equal(versionFor(14), 1);
  assert.equal(versionFor(15), 2);
  assert.equal(versionFor(213), 10);
  assert.equal(versionFor(214), 0);
  assert.equal(qrMatrix("https://mamarmiton.duckdns.org:51820/#/invitation/ABCD-EFGH-JKLM-NPQR").length, 37);  // version 5
  assert.throws(() => qrMatrix("x".repeat(214)));
});

test("every matrix keeps its finder patterns and timing lines", () => {
  for (const len of [1, 20, 60, 120, 200]) {
    const m = qrMatrix("a".repeat(len));
    const n = m.length;
    for (const [x0, y0] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
      assert.ok(m[y0][x0] && m[y0 + 6][x0 + 6] && !m[y0 + 1][x0 + 1] && m[y0 + 3][x0 + 3], `finder at ${x0},${y0}`);
    }
    for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }
    assert.equal(m[n - 8][8], true);  // the dark module
  }
});

test("the SVG path draws one square per dark module, inside the quiet zone", () => {
  const m = [[true, false], [false, true]];
  assert.equal(qrPath(m, 4), "M4 4h1v1h-1zM5 5h1v1h-1z");
});

test("invitation links put the code in the fragment and read it back", () => {
  const link = inviteLink("https://example.org/", "abcd efgh-jklm.npqr");
  assert.equal(link, "https://example.org/#/invitation/ABCD-EFGH-JKLM-NPQR");
  assert.equal(inviteFromHash(new URL(link).hash), "ABCD-EFGH-JKLM-NPQR");
  assert.equal(inviteFromHash("#/invitation/abcd%20efgh"), "ABCD-EFGH");
  assert.equal(inviteFromHash("#/invitation/"), "");
  assert.equal(inviteFromHash("#/r/123"), "");
  assert.equal(inviteFromHash("#/invitation/%E0%A4%A"), "E0A4-A");  // bad escape: read as typed
  assert.equal(inviteFromHash(`#/invitation/${"A".repeat(80)}`), "");
  assert.equal(normalizeInviteCode("  wxyz-2345 "), "WXYZ-2345");
});

test("the invitation message leads with the link and keeps the code as a fallback", () => {
  const link = "https://site.example/#/invitation/ABCD-EFGH-JKLM-NPQR";
  const msg = inviteMessage("ABCD-EFGH-JKLM-NPQR", "http://192.168.1.10:8000", "2026-12-04T08:50:00Z", link);
  assert.ok(msg.indexOf(link) < msg.indexOf("entre ce code : ABCD-EFGH-JKLM-NPQR"));
  assert.match(msg, /va sur https:\/\/site\.example\//);  // the public site, not the admin's own address
  assert.doesNotMatch(msg, /192\.168/);
  assert.match(msg, /décembre 2026/);
  const old = inviteMessage("ABCD", "https://example.org", "2026-12-04T08:50:00Z");
  assert.match(old, /Ouvre https:\/\/example\.org\//);
});

test("password-reset links: the token is read back only when it looks like one", async () => {
  const { resetFromHash, resetMessage } = await import("../../mamarmiton_server/web/invitelink.js");
  const token = "Ab3_-xYz0123456789abcdefGHIJKLmnop";
  assert.equal(resetFromHash(`#/nouveau-mot-de-passe/${token}`), token);
  assert.equal(resetFromHash("#/nouveau-mot-de-passe/court"), "");
  assert.equal(resetFromHash("#/nouveau-mot-de-passe/abc%20def<script>aaaaaaaaaaaaaa"), "");
  assert.equal(resetFromHash(`#/invitation/${token}`), "");
  const msg = resetMessage("maman", `https://x.example/#/nouveau-mot-de-passe/${token}`, "2026-12-04T08:50:00Z");
  assert.match(msg, /« maman »/);
  assert.ok(msg.includes(token));
  assert.match(msg, /une fois/);
});
