import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import { googleLogin } from "./google-login.mjs";
import { createAccessGate } from "./access.mjs";

export function accessOptions(config = {}, flags = {}) {
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      Object.entries(config).some(([key, value]) => !["sso", "auth"].includes(key) || typeof value !== "boolean")) {
    throw Error("access の sso と auth は true または false で指定してください。");
  }
  return { sso: flags.sso ?? config.sso ?? false, auth: flags.auth ?? config.auth ?? false };
}

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw Error(name + " を設定してください。");
  return value;
}

export async function loadConsoleAccess(options, port, env = process.env) {
  if (!options.sso && !options.auth) return { origin: new URL("http://127.0.0.1:" + port).origin };
  const origin = new URL("https://localhost:" + port).origin;
  const file = required(env.LAKDA_CONSOLE_CREDENTIALS, "LAKDA_CONSOLE_CREDENTIALS");
  let credentials;
  try { credentials = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch { throw Error("コンソールの認証設定ファイルを読み込めません。"); }
  if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) throw Error("認証設定を確認してください。");
  const hasDomains = Object.hasOwn(credentials, "googleAllowedEmailDomains");
  if (hasDomains && !options.sso) throw Error("googleAllowedEmailDomains を使うには Google SSO を有効にしてください。");
  const hasLegacyUser = "googleSubject" in credentials || "totpSecret" in credentials;
  let operators = credentials.operators;
  if (operators === undefined) {
    operators = hasDomains && !hasLegacyUser ? [] :
      [{ id: "operator", googleSubject: credentials.googleSubject, totpSecret: credentials.totpSecret }];
  } else if (hasLegacyUser) throw Error("利用者の設定形式が混在しています。");
  if (!Array.isArray(operators) || (!operators.length && !hasDomains)) throw Error("operators に利用者を登録してください。");
  const ids = new Set(), subjects = new Set(), seeds = new Set();
  for (const user of operators) {
    if (!user || typeof user.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(user.id) || ids.has(user.id)) throw Error("利用者 ID が不正または重複しています。");
    ids.add(user.id);
    if (user.googleSubject !== undefined || options.sso) {
      if (typeof user.googleSubject !== "string" || !/^[\x21-\x7e]{1,255}$/.test(user.googleSubject) || subjects.has(user.googleSubject)) throw Error("googleSubject が不正または重複しています。");
      subjects.add(user.googleSubject);
    }
    if (user.totpSecret !== undefined) {
      if (typeof user.totpSecret !== "string" || !/^[A-Z2-7]{32}$/.test(user.totpSecret) || seeds.has(user.totpSecret)) throw Error("利用者専用の32文字の Base32 鍵を設定してください。");
      seeds.add(user.totpSecret);
    }
  }
  const google = options.sso && googleLogin({
    clientId: required(credentials.googleClientId, "googleClientId"),
    clientSecret: required(credentials.googleClientSecret, "googleClientSecret"), callback: origin + "/auth/google/callback",
    allowedEmailDomains: credentials.googleAllowedEmailDomains,
  });
  const tls = {
    cert: await readFile(required(env.LAKDA_CONSOLE_TLS_CERT, "LAKDA_CONSOLE_TLS_CERT")),
    key: await readFile(required(env.LAKDA_CONSOLE_TLS_KEY, "LAKDA_CONSOLE_TLS_KEY")),
  };
  let factors;
  if (options.auth) {
    const { openFactors } = await import("./mfa-store.mjs");
    factors = openFactors(file, operators);
    if (!google && !operators.some(({ id }) => factors.status(id).enrolled)) {
      factors.close();
      throw Error("Auth 単独で使うには、認証アプリを登録するか利用者専用の totpSecret を用意してください。");
    }
  }
  return { origin, tls, hasFactors: !!factors,
    authorize: createAccessGate({ origin, google, operators, factors, allowDomainUsers: hasDomains && !operators.length }) };
}
