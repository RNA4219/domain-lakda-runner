import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { TOTP } from "otpauth";

const digest = value => createHash("sha256").update(value).digest("hex");
const recoveryPattern = /^(?:[A-F0-9]{4}-){7}[A-F0-9]{4}$/;

function seal(key, id, secret) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(secret, "ascii"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function unseal(key, id, bytes) {
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("ascii");
}

function matchedStep(secret, code, now) {
  if (!/^\d{6}$/.test(code)) return -1;
  const supplied = Buffer.from(code);
  const totp = new TOTP({ secret, algorithm: "SHA1", digits: 6, period: 30 });
  const step = Math.floor(now / 30_000);
  let matched = -1;
  for (let i = Math.max(0, step - 1); i <= step + 1; i++) {
    if (timingSafeEqual(supplied, Buffer.from(totp.generate({ timestamp: i * 30_000 })))) matched = i;
  }
  return matched;
}

// 登録、コード消費、失敗回数、セッションの世代を同じ書き込みトランザクションに束ねる。
export function openFactors(file, operators) {
  const path = file + ".mfa.sqlite", keyFile = file + ".mfa.key";
  if (!existsSync(path) && existsSync(keyFile)) throw Error("MFA のデータベースがありません。");
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  let key;
  const sql = statement => db.prepare(statement);
  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try { const value = work(); db.exec("COMMIT"); return value; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  try {
    db.exec("PRAGMA busy_timeout=5000");
    transaction(() => {
      const initialized = sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='metadata'").get();
      if (initialized) {
        key = readFileSync(keyFile);
        if (key.length !== 32 || sql("SELECT key_hash FROM metadata").get()?.key_hash !== digest(key)) {
          throw Error("MFA の暗号鍵とデータベースが一致しません。");
        }
      } else {
        if (existsSync(keyFile) || sql("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw Error("MFA の保存状態を確認してください。");
        key = randomBytes(32);
        writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 });
        db.exec(`CREATE TABLE metadata (key_hash TEXT PRIMARY KEY);
          CREATE TABLE factors (id TEXT PRIMARY KEY, subject TEXT UNIQUE, seed BLOB,
            step INTEGER NOT NULL DEFAULT -1, failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE recovery (id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(id,hash));`);
        sql("INSERT INTO metadata VALUES(?)").run(digest(key));
      }
      // 初期設定の鍵と、利用者が後から変更した端末の鍵を区別する。
      if (!sql("PRAGMA table_info(factors)").all().some(column => column.name === "bootstrap_hash")) {
        db.exec("ALTER TABLE factors ADD COLUMN bootstrap_hash TEXT");
      }
      for (const { id, googleSubject, totpSecret } of operators) {
        let saved = sql("SELECT subject, seed, bootstrap_hash FROM factors WHERE id=?").get(id);
        if (googleSubject) {
          const linked = sql("SELECT id, seed FROM factors WHERE subject=?").get(googleSubject);
          if (linked && linked.id !== id) {
            if (saved || !linked.id.startsWith("google.")) throw Error("登録済みの利用者と Google アカウントが一致しません。");
            // 個別許可に切り替えても同じ認証アプリと回復コードを使う。暗号鍵の AAD は利用者 ID。
            const seed = linked.seed ? seal(key, id, unseal(key, linked.id, linked.seed)) : null;
            sql("UPDATE factors SET id=?, seed=?, version=version+1 WHERE id=?").run(id, seed, linked.id);
            sql("UPDATE recovery SET id=? WHERE id=?").run(id, linked.id);
            saved = { subject: googleSubject, seed };
          }
        }
        if (saved?.subject && googleSubject && saved.subject !== googleSubject) throw Error("登録済みの利用者と Google アカウントが一致しません。");
        if (!saved) sql("INSERT INTO factors(id,subject) VALUES(?,?)").run(id, googleSubject ?? null);
        else if (!saved.subject && googleSubject) sql("UPDATE factors SET subject=? WHERE id=?").run(googleSubject, id);
        if (totpSecret && saved?.bootstrap_hash !== digest(totpSecret)) {
          if (saved?.seed && unseal(key, id, saved.seed) !== totpSecret) throw Error("登録済みの認証アプリと設定の鍵が一致しません。");
          sql("UPDATE factors SET bootstrap_hash=? WHERE id=?").run(digest(totpSecret), id);
        }
        if (totpSecret && !saved?.seed) {
          const used = id === "operator" && existsSync(file + ".totp-used") ? readdirSync(file + ".totp-used").filter(n => /^\d{1,12}$/.test(n)) : [];
          const last = used.reduce((max, name) => Math.max(max, Number(name)), -1);
          sql("UPDATE factors SET seed=?,step=?,version=version+1 WHERE id=?").run(seal(key, id, totpSecret), last, id);
        }
      }
    });
  } catch (error) { db.close(); throw error; }

  function newCodes(id) {
    sql("DELETE FROM recovery WHERE id=?").run(id);
    const insert = sql("INSERT INTO recovery(id,hash) VALUES(?,?)");
    return Array.from({ length: 10 }, () => {
      const code = randomBytes(16).toString("hex").toUpperCase().match(/.{4}/g).join("-");
      insert.run(id, digest(code));
      return code;
    });
  }

  return {
    resolveGoogleUser(subject, newId) {
      return transaction(() => {
        const saved = sql("SELECT id FROM factors WHERE subject=?").get(subject);
        if (saved) return saved.id;
        sql("INSERT INTO factors(id,subject) VALUES(?,?)").run(newId, subject);
        return newId;
      });
    },
    status(id) {
      return sql("SELECT version, seed IS NOT NULL AS enrolled FROM factors WHERE id=?").get(id);
    },
    // 新しい鍵は、このブラウザーが本人確認後に開始した登録・変更からだけ渡す。
    prove({ id, version, code, now, action = "verify", seed, recovery = false }) {
      return transaction(() => {
        const row = sql("SELECT * FROM factors WHERE id=?").get(id);
        if (!row || row.version !== version || (action === "confirm" ? !!row.seed : !row.seed)) return { status: 401 };
        if (row.locked_until > now) return { status: 429, retry: Math.ceil((row.locked_until - now) / 1000) };
        const newSeed = action === "confirm" || action === "replace";
        let step = newSeed ? -1 : row.step, valid = false;
        if (recovery && !newSeed) {
          valid = recoveryPattern.test(code) && sql("DELETE FROM recovery WHERE id=? AND hash=?").run(id, digest(code)).changes === 1;
        } else {
          const candidate = matchedStep(newSeed ? seed : unseal(key, id, row.seed), code, now);
          if (candidate > step) { step = candidate; valid = true; }
        }
        if (!valid) {
          const failures = (row.locked_until ? 0 : row.failures) + 1;
          const locked = failures >= 5 ? now + 900_000 : 0;
          sql("UPDATE factors SET failures=?,locked_until=? WHERE id=?").run(failures, locked, id);
          return locked ? { status: 429, retry: 900 } : { status: 401 };
        }
        const next = version + Number(action !== "verify");
        sql("UPDATE factors SET seed=?,step=?,version=?,failures=0,locked_until=0 WHERE id=?")
          .run(newSeed ? seal(key, id, seed) : row.seed, step, next, id);
        return { status: 200, version: next, codes: action === "verify" ? undefined : newCodes(id) };
      });
    },
    close() { db.close(); },
  };
}
