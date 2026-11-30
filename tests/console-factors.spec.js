import { expect, test } from "@playwright/test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret, TOTP } from "otpauth";
import { openFactors } from "../scripts/local-console/mfa-store.mjs";

test("登録鍵の暗号化、利用済み時間枠と15分のロックを再起動・別接続をまたいで維持する", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lakda-factor-test-"));
  const file = join(dir, "users.json"), operators = [{ id: "a" }, { id: "b" }];
  const seed = new Secret({ size: 20 }).base32, otp = new TOTP({ secret: seed });
  const now = 1_800_000_000_000;
  const stores = [];
  try {
    const first = openFactors(file, operators), second = openFactors(file, operators);
    stores.push(first, second);
    const enroll = first.prove({ id: "a", version: 0, action: "confirm", seed, code: otp.generate({ timestamp: now }), now });
    expect(enroll.codes).toHaveLength(10);
    const disk = await readFile(file + ".mfa.sqlite");
    for (const secret of [seed, ...enroll.codes]) expect(disk.includes(Buffer.from(secret))).toBe(false);
    expect(second.prove({ id: "a", version: 1, code: otp.generate({ timestamp: now - 30_000 }), now }).status).toBe(401);
    expect(second.prove({ id: "a", version: 1, code: enroll.codes[0], recovery: true, now }).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      const result = stores[i % 2].prove({ id: "a", version: 1, code: enroll.codes[0], recovery: true, now });
      expect(result.status).toBe(i === 4 ? 429 : 401);
    }
    const reopened = openFactors(file, operators);
    stores.push(reopened);
    const recovery = { id: "a", version: 1, code: enroll.codes[1], recovery: true };
    expect(reopened.prove({ ...recovery, now: now + 899_999 })).toEqual({ status: 429, retry: 1 });
    expect(reopened.prove({ ...recovery, now: now + 900_000 }).status).toBe(200);
    expect(second.status("b").enrolled).toBe(0);
  } finally {
    for (const store of stores) store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("以前の単独設定で消費済みのコードを移行する", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lakda-factor-legacy-"));
  const file = join(dir, "operator.json"), seed = new Secret({ size: 20 }).base32, now = Date.now();
  let factors;
  try {
    await mkdir(file + ".totp-used");
    await writeFile(join(file + ".totp-used", String(Math.floor(now / 30_000))), "");
    factors = openFactors(file, [{ id: "operator", totpSecret: seed }]);
    expect(factors.prove({ id: "operator", version: 1, code: new TOTP({ secret: seed }).generate({ timestamp: now }), now }).status).toBe(401);
  } finally {
    factors?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
