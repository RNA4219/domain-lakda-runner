import { createHash, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { URL, URLSearchParams } from "node:url";
import { Secret } from "otpauth";
import { normalizeEmail } from "./google-login.mjs";
import { authPage, loginPath, settingsPath, proofPath, recoveryPath, startPath, confirmPath, renewPath,
  googleLoginPage, registrationError, logoutForm, retryLink, proofPage, settingsPage, enrollPage, enrollmentRetryPage, recoveryCodesPage } from "./mfa-pages.mjs";

async function readForm(req, limit = 512) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString());
  for (const key of form.keys()) if (form.getAll(key).length !== 1) return null;
  return form;
}

// Only console documents can be resumed. In particular, authentication routes and API actions are never destinations.
function consoleDestination(value, origin, hasFactors) {
  if (!value?.startsWith("/") || !URL.canParse(value, origin)) return "/";
  const url = new URL(value, origin);
  if (url.origin !== origin) return "/";
  const path = url.pathname;
  if (["/", "/run", "/surfaces", "/coverage", "/architecture"].includes(path) ||
      (hasFactors && path === settingsPath) || path.startsWith("/v/")) return path + url.search;
  return "/";
}

function loginLink(path, destination) {
  return destination === "/" ? path : path + "?returnTo=" + encodeURIComponent(destination);
}

export function createAccessGate({ origin, google, operators, factors, hasDomains = false, clock = Date.now }) {
  const sessions = new Map(), ids = new Set(operators.map(user => user.id));
  const subjects = new Map(operators.map(user => [user.googleSubject, user.id]));
  const domainOnly = hasDomains && operators.length === 0;
  const cookieName = "__Host-lakda-" + (new URL(origin).port || "443");
  const random = () => randomBytes(32).toString("base64url");
  return async function authorize(req, res, url) {
    const now = clock();
    for (const [key, entry] of sessions) if (entry.expires <= now) sessions.delete(key);
    const cookie = (req.headers.cookie ?? "").split(";").map(part => part.trim()).find(part => part.startsWith(cookieName + "="));
    const id = cookie?.slice(cookieName.length + 1);
    const loginNonce = /^login\.([A-Za-z0-9_-]{43})$/.exec(id ?? "")?.[1];
    const session = sessions.get(id);
    function current() {
      return session && sessions.get(id) === session && clock() < session.expires &&
        (!factors || !session.user || factors.status(session.user)?.version === session.version);
    }
    const active = current() ? session : undefined;
    const ready = active?.stage === "ready", path = url.pathname;
    const returnTo = active?.returnTo ?? consoleDestination(url.searchParams.get("returnTo"), origin, factors);
    const settings = path === settingsPath || path.startsWith(settingsPath + "/");
    if (ready && !settings && !path.startsWith("/auth/")) return true;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", path.includes("callback") ? "no-referrer" : "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const register = google && path === "/auth/register";
    const googleForm = google && [loginPath, "/auth/register", "/auth/google"].includes(path);
    const formOrigins = googleForm ? "'self' https://accounts.google.com" : "'self'";
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self'; font-src 'self'; form-action " + formOrigins + "; frame-ancestors 'none'; base-uri 'none'");
    const html = (status, document) => {
      // Keep the destination with this tab's forms and retry links until a server-side session exists.
      if (!ready && returnTo !== "/") document = document.replace(/(action|href)="(\/auth\/(?:google|register|login|totp|mfa(?:\/recovery)?))"/g,
        (_, attr, route) => attr + '="' + loginLink(route, returnTo) + '"');
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(document);
    };
    const page = (status, body) => html(status, authPage(body, status));
    const redirect = location => res.writeHead(303, { Location: location }).end();
    const setCookie = (value, seconds) => res.setHeader("Set-Cookie", cookieName + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + seconds);
    function issue(stage, data, expires) {
      sessions.delete(id);
      if (sessions.size >= 512) { page(503, "時間をおいて再試行してください。"); return false; }
      const newId = random();
      sessions.set(newId, { ...data, stage, expires, csrf: random(), returnTo: stage === "ready" ? undefined : returnTo });
      setCookie(newId, Math.ceil((expires - clock()) / 1000));
      return true;
    }
    const next = active?.stage === "enroll" ? settingsPath : active?.stage === "totp" ? proofPath : loginPath;
    function goToLogin() {
      const requested = req.method === "GET" && url.origin === origin ? consoleDestination(path + url.search, origin, factors) : "/";
      if (active && requested !== "/" && (!active.returnTo || active.returnTo === "/")) active.returnTo = requested;
      redirect(loginLink(next, active?.returnTo ?? requested));
    }
    const recent = active && now - active.issued < 600_000;
    const needsId = !google && ids.size > 1;

    if (req.method === "POST" && (settings || path.startsWith("/auth/")) && req.headers.origin !== origin) {
      page(403, "コンソールの画面から操作してください。");
    } else if (req.method === "GET" && (path === loginPath || register)) {
      if (ready) page(200, '<a href="/">コンソールを開く</a>' + logoutForm);
      else if (next !== loginPath) redirect(next);
      else if (google) {
        // Unauthenticated page views must not consume slots in the bounded session store.
        const csrf = active?.csrf ?? loginNonce ?? random();
        if (!active) setCookie("login." + csrf, 300);
        html(200, googleLoginPage(csrf, !!register, hasDomains));
      } else page(200, proofPage(false, needsId));
    } else if (google && ((path === "/auth/google" && ["GET", "POST"].includes(req.method)) || (register && req.method === "POST"))) {
      let email;
      if (req.method === "POST") {
        const form = await readForm(req, register ? 2048 : 512);
        const csrf = active?.stage === "google" && current() ? active.csrf : loginNonce;
        if (!csrf || form?.get("csrf") !== csrf) {
          page(403, "ログイン画面を開き直してください。" + retryLink); return false;
        }
        if (register) {
          email = normalizeEmail(form.get("email"));
          if (!email) {
            page(400, 'メールアドレスを確認してください。<p><a href="/auth/register">新規登録に戻る</a></p>'); return false;
          }
        }
      }
      const { attempt, location } = google.begin(email);
      if (issue("google", { attempt }, now + 300_000)) redirect(location);
    } else if (google && req.method === "GET" && path === "/auth/google/callback") {
      if (active?.stage !== "google") { page(401, "ログインをやり直してください。" + retryLink); return false; }
      sessions.delete(id);
      let identity;
      try { identity = await google.complete(active.attempt, url.searchParams); }
      catch {
        page(401, active.attempt.registrationEmail ? registrationError(hasDomains) : "Google ログインを確認できませんでした。" + retryLink);
        return false;
      }
      let user = subjects.get(identity.subject);
      if (!user && domainOnly) {
        // 静的な利用者 ID には使えない区切りを使い、Google の sub ごとに固定する。
        const domainId = "google." + createHash("sha256").update(identity.subject).digest("base64url");
        user = factors ? factors.resolveGoogleUser(identity.subject, domainId) : domainId;
      }
      const factor = user && factors?.status(user);
      if (!user || (factors && !factor)) {
        page(401, active.attempt.registrationEmail ? registrationError(hasDomains) : "このアカウントでは利用できません。" + retryLink);
        return false;
      }
      const until = Math.min(identity.expires, now + 3600_000);
      const stage = !factors ? "ready" : factor.enrolled ? "totp" : "enroll";
      if (issue(stage, { user, version: factor?.version, issued: identity.issued, until }, stage === "ready" ? until : Math.min(until, now + 300_000))) {
        redirect(stage === "ready" ? returnTo : stage === "totp" ? proofPath : settingsPath);
      }
    } else if (factors && settings) {
      if (!active || (!ready && active.stage !== "enroll")) { goToLogin(); return false; }
      if (req.method === "GET" && path === settingsPath) {
        if (ready) delete active.seed;
        page(200, settingsPage(active, recent)); return false;
      }
      if (req.method !== "POST" || ![startPath, confirmPath, renewPath].includes(path)) { page(404, retryLink); return false; }
      const form = await readForm(req);
      if (!current() || clock() - active.issued >= 600_000 || form?.get("csrf") !== active.csrf) {
        page(403, "もう一度ログインしてください。" + logoutForm); return false;
      }
      const code = form.get("code") ?? "";
      if (path === startPath) {
        if (ready && !active.usedRecovery) {
          const proof = factors.prove({ id: active.user, version: active.version, code, recovery: code.length === 39, now: clock() });
          if (proof.status !== 200) { rejected(proof, settingsPath); return false; }
        }
        const seed = new Secret({ size: 20 }).base32;
        active.seed = seed;
        page(200, enrollPage(active.user, seed, active.csrf, ready)); return false;
      }
      const confirm = path === confirmPath && active.seed;
      if (!confirm && !(path === renewPath && ready)) { page(403, retryLink); return false; }
      const action = confirm ? (ready ? "replace" : "confirm") : "renew";
      const proof = factors.prove({ id: active.user, version: active.version, action,
        seed: active.seed, code, recovery: !confirm && code.length === 39, now: clock() });
      if (proof.status !== 200) { rejected(proof, settingsPath); return false; }
      if (issue("ready", { user: active.user, version: proof.version, issued: active.issued, until: active.until }, active.until)) {
        page(200, recoveryCodesPage(proof.codes, ready ? "/" : returnTo));
      }
    } else if (factors && req.method === "GET" && [proofPath, recoveryPath].includes(path)) {
      if (ready) redirect("/");
      else if (google && active?.stage !== "totp") redirect(next);
      else page(200, proofPage(path === recoveryPath, needsId, active?.stage === "totp"));
    } else if (factors && req.method === "POST" && ["/auth/totp", proofPath, recoveryPath].includes(path)) {
      const form = await readForm(req);
      if (google && (active?.stage !== "totp" || !current())) { page(401, "Google でログインしてください。" + retryLink); return false; }
      const user = google ? active.user : needsId ? form?.get("operator") : operators[0].id;
      const status = (google || ids.has(user)) && factors.status(user);
      if (!status?.enrolled || !form) { page(401, "入力を確認してください。" + retryLink); return false; }
      const proof = factors.prove({ id: user, version: google ? active.version : status.version,
        code: form.get("code") ?? "", recovery: path === recoveryPath, now: clock() });
      if (proof.status !== 200) { rejected(proof, path === recoveryPath ? recoveryPath : proofPath); return false; }
      const until = google ? active.until : clock() + 3600_000;
      if (issue("ready", { user, version: proof.version, issued: google ? active.issued : clock(), until, usedRecovery: path === recoveryPath }, until)) redirect(returnTo);
    } else if (req.method === "POST" && path === "/auth/logout") {
      sessions.delete(id); setCookie("", 0); redirect(loginPath);
    } else if (settings || path.startsWith("/auth/")) {
      page(404, "この方法は利用できません。" + retryLink);
    } else if (path.startsWith("/api/") || req.method !== "GET") {
      const partial = next !== loginPath;
      res.writeHead(partial ? 403 : 401, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(
        partial ? { error: "二要素認証が必要です。", details: { mfa: active.stage === "enroll" ? "enrollment_required" : "verification_required", next } } :
          { error: "ログインしてください。" }));
    } else goToLogin();
    return false;

    function rejected(proof, back) {
      if (proof.retry) res.setHeader("Retry-After", proof.retry);
      if (path === confirmPath) { page(proof.status, enrollmentRetryPage(active.csrf, proof.retry, ready)); return; }
      page(proof.status, (proof.retry ? "しばらく待ってから再試行してください。" : "入力を確認してください。") + '<p><a href="' + back + '">戻る</a></p>');
    }
  };
}
