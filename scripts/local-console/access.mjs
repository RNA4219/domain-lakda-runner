import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFile, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL, URLSearchParams } from "node:url";
import { Secret, TOTP } from "otpauth";
import { googleLogin } from "./google-login.mjs";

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
  const tls = {
    cert: await readFile(required(env.LAKDA_CONSOLE_TLS_CERT, "LAKDA_CONSOLE_TLS_CERT")),
    key: await readFile(required(env.LAKDA_CONSOLE_TLS_KEY, "LAKDA_CONSOLE_TLS_KEY")),
  };
  let google, verifyCode;
  if (options.sso) {
    google = googleLogin({
      clientId: required(credentials?.googleClientId, "googleClientId"),
      clientSecret: required(credentials?.googleClientSecret, "googleClientSecret"),
      subject: required(credentials?.googleSubject, "googleSubject"), callback: origin + "/auth/google/callback",
    });
  }
  if (options.auth) {
    const value = required(credentials?.totpSecret, "totpSecret");
    if (!/^[A-Z2-7]{32}$/.test(value)) throw Error("totpSecret に20バイトの鍵をBase32の32文字で指定してください。");
    const totp = new TOTP({ secret: Secret.fromBase32(value), algorithm: "SHA1", digits: 6, period: 30 });
    // 同じ設定を使う別プロセスや再起動後も、使用済みの時間枠を共有する。
    const directory = file + ".totp-used";
    await mkdir(directory, { recursive: true, mode: 0o700 });
    verifyCode = async (token, now) => {
      if (!/^\d{6}$/.test(token)) return false;
      const delta = totp.validate({ token, timestamp: now, window: 1 });
      if (delta === null) return false;
      const counter = Math.floor(now / 30_000);
      const used = String(counter + delta);
      try { await writeFile(join(directory, used), "", { flag: "wx", mode: 0o600 }); }
      catch (error) { if (error.code === "EEXIST") return false; throw error; }
      for (const name of await readdir(directory)) {
        if (/^\d+$/.test(name) && Number(name) < counter - 1) {
          await unlink(join(directory, name)).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
      }
      return true;
    };
  }
  return { origin, tls, authorize: createAccessGate({ origin, google, verifyCode }) };
}

const loginPath = "/auth/login";
const html = content => '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lakda ログイン</title><main><h1>Lakda コンソール</h1>' + content + '</main></html>';
const codeForm = '<form method="post" action="/auth/totp"><label>認証アプリの6桁のコード <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><button>ログイン</button></form>';
const googleLink = '<a href="/auth/google">Google でログイン</a>';
const retryLink = '<p><a href="/auth/login">ログインに戻る</a></p>';
const logoutForm = '<form method="post" action="/auth/logout"><button>ログアウト</button></form>';

export function withLogout(document) {
  // 一部のコンソール画面では HTML で省略可能な body の終了タグを省いている。
  return document.replace(/(?:<\/body>\s*)?(?:<\/html>\s*)?$/i, ending => logoutForm + ending);
}

async function submittedCode(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return "";
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128) return "";
    chunks.push(chunk);
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString());
  return params.getAll("code").length === 1 ? params.get("code") : "";
}

export function createAccessGate({ origin, google, verifyCode, clock = Date.now }) {
  const sessions = new Map();
  const cookieName = "__Host-lakda-" + (new URL(origin).port || "443");
  let failures = 0, retryAt = 0;
  // true の場合にのみ既存のコンソールへ進む。
  return async function authorize(req, res, url) {
    const now = clock();
    for (const [id, session] of sessions) if (session.expires <= now) sessions.delete(id);
    const cookie = (req.headers.cookie ?? "").split(";").map(part => part.trim()).find(part => part.startsWith(cookieName + "="));
    const id = cookie?.slice(cookieName.length + 1);
    const session = sessions.get(id);
    const path = url.pathname;
    if (!path.startsWith("/auth/") && session?.stage === "ready") return true;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", path === loginPath ? "same-origin" : "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const page = (status, body) => res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(html(body));
    const redirect = location => res.writeHead(303, { Location: location }).end();
    const setCookie = (value, seconds) => res.setHeader("Set-Cookie", cookieName + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds);
    function issue(stage, expires, attempt) {
      sessions.delete(id);
      if (sessions.size >= 512) { page(503, "時間をおいて再試行してください。"); return false; }
      const newId = randomBytes(32).toString("base64url");
      sessions.set(newId, { stage, expires, attempt });
      setCookie(newId, Math.ceil((expires - clock()) / 1000));
      return true;
    }
    if (req.method === "GET" && path === loginPath) {
      page(200, session?.stage === "ready" ? '<a href="/">コンソールを開く</a>' + logoutForm :
        google && session?.stage !== "totp" ? googleLink : codeForm);
    } else if (google && req.method === "GET" && path === "/auth/google") {
      const { attempt, location } = google.begin();
      if (issue("google", now + 300_000, attempt)) redirect(location);
    } else if (google && req.method === "GET" && path === "/auth/google/callback") {
      if (session?.stage !== "google") { page(401, "ログインをやり直してください。" + retryLink); return false; }
      sessions.delete(id);
      let expires;
      try { expires = Math.min(await google.complete(session.attempt, url.searchParams), now + 3600_000); }
      catch { page(401, "Google ログインを確認できませんでした。" + retryLink); return false; }
      if (verifyCode) {
        // Google の有効期限は第二段階でも引き継ぐ。コード入力は5分以内。
        if (issue("totp", Math.min(now + 300_000, expires), { expires })) redirect(loginPath);
      } else if (issue("ready", expires)) redirect("/");
    } else if (req.method === "POST" && path.startsWith("/auth/") && req.headers.origin !== origin) {
      page(403, "コンソールのログイン画面から操作してください。");
    } else if (verifyCode && req.method === "POST" && path === "/auth/totp") {
      if (google && session?.stage !== "totp") { page(401, googleLink); return false; }
      const token = await submittedCode(req);
      if (clock() >= retryAt) { failures = 0; retryAt = clock() + 60_000; }
      if (failures >= 5) {
        res.setHeader("Retry-After", Math.max(1, Math.ceil((retryAt - clock()) / 1000)));
        page(429, "しばらく待ってから入力してください。" + retryLink); return false;
      }
      // 並行する照合も試行回数に含める。
      failures++;
      if (google && (sessions.get(id) !== session || session.expires <= clock())) { page(401, googleLink); return false; }
      if (!await verifyCode(token, clock())) { page(401, "コードを確認してください。" + retryLink); return false; }
      if (google && (sessions.get(id) !== session || session.expires <= clock())) { page(401, googleLink); return false; }
      failures = 0;
      if (issue("ready", session?.attempt?.expires ?? clock() + 3600_000)) redirect("/");
    } else if (req.method === "POST" && path === "/auth/logout") {
      sessions.delete(id); setCookie("", 0); redirect(loginPath);
    } else if (path.startsWith("/auth/")) {
      page(404, "このログイン方法は利用できません。" + retryLink);
    } else if (path.startsWith("/api/") || req.method !== "GET") {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: "ログインしてください。" }));
    } else redirect(loginPath);
    return false;
  };
}
