// CLI のテストプロセスだけで token と JWKS の HTTPS 応答を置き換える。
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Buffer } from "node:buffer";

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256" };
const accounts = new Map([
  ["domain-member", { email: "member@example.org", email_verified: true, hd: "example.org" }],
  ["another-member", { email: "another@example.org", email_verified: true, hd: "example.org" }],
  ["external-member", { email: "member@example.net", email_verified: true, hd: "example.net" }],
  ["unverified-member", { email: "member@example.org", email_verified: false, hd: "example.org" }],
  ["different-workspace", { email: "member@example.org", email_verified: true, hd: "example.net" }],
]);
globalThis.fetch = async (url, options) => {
  if (String(url) === "https://www.googleapis.com/oauth2/v3/certs") return globalThis.Response.json({ keys: [jwk] });
  if (String(url) !== "https://oauth2.googleapis.com/token") throw Error("Unexpected test connection");
  const { nonce, challenge, sub = "operator", invalid } = JSON.parse(Buffer.from(options.body.get("code"), "base64url").toString());
  if (challenge !== createHash("sha256").update(options.body.get("code_verifier")).digest("base64url") ||
      options.body.get("client_secret") !== "fixture-client-secret") return new globalThis.Response(null, { status: 400 });
  const now = Math.floor(Date.now() / 1000), access = "fixture-access";
  const atHash = createHash("sha256").update(access).digest().subarray(0, 16).toString("base64url");
  const token = await new SignJWT({ ...accounts.get(sub), nonce, auth_time: invalid === "auth_time" ? now + 300 : now, at_hash: invalid === "at_hash" ? "wrong" : atHash })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setSubject(sub)
    .setAudience(invalid === "aud" ? ["fixture-client", "other"] : ["fixture-client"]).setIssuer("https://accounts.google.com")
    .setIssuedAt(invalid === "iat" ? now - 90 : now).setExpirationTime("5m").sign(privateKey);
  return globalThis.Response.json({ id_token: token, access_token: access });
};
