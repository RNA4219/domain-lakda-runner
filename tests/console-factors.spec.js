import { expect, test } from "@playwright/test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("既存の初期鍵から機種変更し、確定と再起動をまたいで新しい端末だけを使う", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lakda-factor-replace-"));
  const file = join(dir, "operator.json"), now = 1_800_000_000_000;
  const oldSeed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", seed = "KRUGS4ZANFZSA5DFKRUGS4ZANFZSA5DF";
  const operators = [{ id: "operator", totpSecret: oldSeed }];
  const oldApp = new TOTP({ secret: oldSeed }), newApp = new TOTP({ secret: seed });
  let factors;
  try {
    openFactors(file, operators).close();
    const legacy = new DatabaseSync(file + ".mfa.sqlite");
    try { legacy.exec("ALTER TABLE factors DROP COLUMN bootstrap_hash"); } finally { legacy.close(); }
    factors = openFactors(file, operators);
    const proof = { id: "operator", version: factors.status("operator").version, now };
    expect(factors.prove({ ...proof, action: "replace", seed, code: "invalid" }).status).toBe(401);
    expect(factors.prove({ ...proof, code: oldApp.generate({ timestamp: now }) }).status).toBe(200);
    const replaced = factors.prove({ ...proof, action: "replace", seed, code: newApp.generate({ timestamp: now }) });
    expect(replaced.codes).toHaveLength(10);
    expect(factors.prove({ ...proof, action: "replace", seed, code: newApp.generate({ timestamp: now }) }).status).toBe(401);
    factors.close();
    factors = undefined;
    expect(() => openFactors(file, [{ id: "operator", totpSecret: "A".repeat(32) }])).toThrow(/設定の鍵/);
    factors = openFactors(file, operators);
    const later = { ...proof, version: replaced.version, now: now + 60_000 };
    expect(factors.prove({ ...later, code: oldApp.generate({ timestamp: later.now }) }).status).toBe(401);
    expect(factors.prove({ ...later, code: newApp.generate({ timestamp: later.now }) }).status).toBe(200);
  } finally {
    factors?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ドメイン許可から個別許可に切り替えても本人の認証アプリと回復コードの使用履歴を引き継ぐ", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lakda-factor-domain-"));
  const file = join(dir, "users.json"), now = 1_800_000_000_000;
  let domain, individual;
  try {
    domain = openFactors(file, []);
    function enroll(subject, seed) {
      const id = domain.resolveGoogleUser(subject, "google." + subject);
      const otp = new TOTP({ secret: seed });
      const { codes } = domain.prove({ id, version: 0, action: "confirm", seed, code: otp.generate({ timestamp: now }), now });
      return { id, otp, codes };
    }
    const alice = enroll("subject-a", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP");
    const bob = enroll("subject-b", "KRUGS4ZANFZSA5DFKRUGS4ZANFZSA5DF");
    expect(domain.prove({ id: alice.id, version: 1, code: alice.codes[0], recovery: true, now }).status).toBe(200);

    individual = openFactors(file, [{ id: "alice", googleSubject: "subject-a" }]);
    const { version } = individual.status("alice");
    const proof = { id: "alice", version, now };
    expect(domain.resolveGoogleUser("subject-a", alice.id)).toBe("alice");
    expect(domain.status(alice.id)).toBeUndefined();
    expect(individual.prove({ ...proof, code: alice.otp.generate({ timestamp: now }) }).status).toBe(401);
    expect(individual.prove({ ...proof, code: alice.codes[0], recovery: true }).status).toBe(401);
    expect(individual.prove({ ...proof, code: bob.codes[0], recovery: true }).status).toBe(401);
    expect(individual.prove({ ...proof, code: alice.codes[1], recovery: true }).status).toBe(200);
    const later = now + 60_000;
    expect(individual.prove({ ...proof, code: alice.otp.generate({ timestamp: later }), now: later }).status).toBe(200);
    expect(domain.prove({ id: bob.id, version: 1, code: bob.codes[0], recovery: true, now }).status).toBe(200);
  } finally {
    individual?.close();
    domain?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
