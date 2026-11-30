// CLI のテストプロセスだけで token と JWKS の HTTPS 応答を置き換える。
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Buffer } from "node:buffer";

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256" };
globalThis.fetch = async (url, options) => {
  if (String(url) === "https://www.googleapis.com/oauth2/v3/certs") return globalThis.Response.json({ keys: [jwk] });
  if (String(url) !== "https://oauth2.googleapis.com/token") throw Error("Unexpected test connection");
  const { nonce, challenge, sub = "operator" } = JSON.parse(Buffer.from(options.body.get("code"), "base64url").toString());
  if (challenge !== createHash("sha256").update(options.body.get("code_verifier")).digest("base64url") ||
      options.body.get("client_secret") !== "fixture-client-secret") return new globalThis.Response(null, { status: 400 });
  const token = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setSubject(sub).setAudience("fixture-client").setIssuer("https://accounts.google.com")
    .setIssuedAt().setExpirationTime("5m").sign(privateKey);
  return globalThis.Response.json({ id_token: token });
};
