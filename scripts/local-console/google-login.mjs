import { createHash, randomBytes } from "node:crypto";
import { URL, URLSearchParams } from "node:url";
import { createRemoteJWKSet, jwtVerify } from "jose";

const issuer = "https://accounts.google.com";
const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const random = () => randomBytes(32).toString("base64url");

function normalizeDomain(value) {
  if (typeof value !== "string" || value.length > 253) return;
  const labels = value.split(".");
  if (labels.length < 2 || /^[0-9]+$/.test(labels.at(-1)) ||
      !labels.every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) return;
  return value.toLowerCase();
}

export function normalizeEmail(value) {
  if (typeof value !== "string") return;
  const parts = value.split("@");
  if (parts.length !== 2 || !parts[0] || /[\p{C}\p{Z}]/u.test(parts[0])) return;
  const domain = normalizeDomain(parts[1]);
  if (domain) return parts[0] + "@" + domain;
}

function allowedDomains(values) {
  if (values === undefined) return;
  if (!Array.isArray(values) || !values.length) throw Error("googleAllowedEmailDomains に許可するドメインを配列で指定してください。");
  const domains = new Set();
  for (const value of values) {
    const domain = normalizeDomain(value);
    if (!domain) throw Error("googleAllowedEmailDomains のドメインの形式を確認してください。");
    domains.add(domain);
  }
  return domains;
}

export function googleLogin({ clientId, clientSecret, callback, allowedEmailDomains }, { request = globalThis.fetch, jwks = keys } = {}) {
  const domains = allowedDomains(allowedEmailDomains);
  return {
    begin(registrationEmail) {
      const attempt = { state: random(), nonce: random(), verifier: random(), started: Math.floor(Date.now() / 1000) };
      const url = new URL("/o/oauth2/v2/auth", issuer);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: callback, response_type: "code", scope: "openid email",
        prompt: "select_account", state: attempt.state, nonce: attempt.nonce,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
      }).toString();
      if (registrationEmail !== undefined) {
        const email = normalizeEmail(registrationEmail);
        if (!email) throw Error("registration email");
        url.searchParams.set("login_hint", email);
        attempt.registrationEmail = email;
      }
      return { attempt, location: url.href };
    },
    async complete(attempt, params) {
      if (params.has("error") || params.getAll("state").length !== 1 || params.get("state") !== attempt.state ||
          params.getAll("code").length !== 1 || !params.get("code")) throw Error("callback");
      const response = await request("https://oauth2.googleapis.com/token", {
        method: "POST", redirect: "error", signal: globalThis.AbortSignal.timeout(8000),
        body: new URLSearchParams({ grant_type: "authorization_code", code: params.get("code"),
          client_id: clientId, client_secret: clientSecret, redirect_uri: callback, code_verifier: attempt.verifier }),
      });
      if (!response.ok) throw Error("exchange");
      const { id_token: token, access_token: access } = await response.json();
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ["RS256"], issuer: [issuer, "accounts.google.com"], audience: clientId,
        requiredClaims: ["sub", "exp", "iat", "nonce"], maxTokenAge: "5m", clockTolerance: 30,
      });
      const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (audiences.length !== 1 || audiences[0] !== clientId || (payload.azp !== undefined && payload.azp !== clientId) ||
          payload.nonce !== attempt.nonce || typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub) ||
          !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) || payload.iat < attempt.started - 30 ||
          payload.exp <= Math.max(payload.iat, Date.now() / 1000)) throw Error("identity");
      if (payload.auth_time !== undefined && (!Number.isSafeInteger(payload.auth_time) || payload.auth_time < 0 ||
          payload.auth_time > payload.iat + 30)) throw Error("auth_time");
      if (payload.at_hash !== undefined && (typeof access !== "string" || !access ||
          createHash("sha256").update(access).digest().subarray(0, 16).toString("base64url") !== payload.at_hash)) throw Error("at_hash");
      if (domains || attempt.registrationEmail !== undefined) {
        const email = normalizeEmail(payload.email);
        if (payload.email_verified !== true || !email ||
            (attempt.registrationEmail !== undefined && email !== attempt.registrationEmail)) throw Error("identity");
        if (domains) {
          const domain = email.split("@")[1];
          const hosted = Object.hasOwn(payload, "hd") ? normalizeDomain(payload.hd) === domain : domain === "gmail.com";
          if (!domains.has(domain) || !hosted) throw Error("identity");
        }
      }
      return { subject: payload.sub, expires: payload.exp * 1000, issued: payload.iat * 1000 };
    },
  };
}
