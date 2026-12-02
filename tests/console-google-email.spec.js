import { expect, test } from "@playwright/test";
import { URL, URLSearchParams } from "node:url";
import { generateKeyPair, SignJWT } from "jose";
import { googleLogin } from "../scripts/local-console/google-login.mjs";

const client = { clientId: "fixture-client", clientSecret: "fixture-secret", callback: "https://localhost/auth/google/callback" };
let keys;
test.beforeAll(async () => { keys = await generateKeyPair("RS256"); });

// 固定の claims をテスト用の鍵で署名し、通常の complete で検証する。
function signIn(allowedEmailDomains, claims, registrationEmail) {
  const google = googleLogin({ ...client, allowedEmailDomains }, {
    jwks: keys.publicKey,
    async request() {
      const token = await new SignJWT({ ...claims, nonce: attempt.nonce }).setProtectedHeader({ alg: "RS256" })
        .setSubject("fixture-subject").setAudience(client.clientId).setIssuer("https://accounts.google.com")
        .setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
      return globalThis.Response.json({ id_token: token });
    },
  });
  const { attempt, location } = google.begin(registrationEmail);
  return {
    hint: new URL(location).searchParams.get("login_hint"),
    complete: () => google.complete(attempt, new URLSearchParams({ state: attempt.state, code: "fixture-code" })),
  };
}

test("許可リストには完全な ASCII DNS ドメインを指定する", () => {
  for (const domains of [[], null, "org.test", [23], [""], ["*.org.test"], ["@org.test"], ["org.test."],
    ["single"], ["127.0.0.1"], ["[::1]"], ["org..test"], ["-org.test"], ["org-.test"], ["例.test"],
    [" org.test"], ["a".repeat(64) + ".test"], [("a".repeat(63) + ".").repeat(4) + "test"]]) {
    expect(() => googleLogin({ ...client, allowedEmailDomains: domains })).toThrow(/googleAllowedEmailDomains/);
  }
});

test("許可されたメールドメインと Google Workspace の hd が完全一致する", async () => {
  const domains = ["Dept.Example", "other.test"];
  const claims = { email: "担当@DEPT.example", email_verified: true, hd: "dept.EXAMPLE" };
  await expect(signIn(domains, claims).complete()).resolves.toMatchObject({ subject: "fixture-subject" });
  for (const change of [{ email_verified: false }, { email_verified: "true" }, { email_verified: 1 },
    { email: null }, { email: "@dept.example" }, { email: "x@y@dept.example" }, { email: "a b@dept.example" },
    { email: "a\u200b@dept.example" }, { email: "a@child.dept.example", hd: "child.dept.example" },
    { email: "a@external.test", hd: "external.test" }, { hd: "other.test" }, { hd: null }, { hd: undefined }]) {
    await expect(signIn(domains, { ...claims, ...change }).complete()).rejects.toThrow("identity");
  }
});

test("gmail.com は hd の省略を許可し、明示した hd はメールと照合する", async () => {
  const claims = { email: "fixture@GMAIL.com", email_verified: true };
  for (const change of [{}, { hd: "GMAIL.COM" }]) {
    await expect(signIn(["gmail.com"], { ...claims, ...change }).complete()).resolves.toMatchObject({ subject: "fixture-subject" });
  }
  for (const change of [{ hd: null }, { hd: "other.test" }, { email: "fixture@googlemail.com" }]) {
    await expect(signIn(["gmail.com"], { ...claims, ...change }).complete()).rejects.toThrow("identity");
  }
});

test("登録時のメールを Google が確認した本人のアドレスと照合する", async () => {
  const email = "sample@Dept.Example";
  const claims = { email: "sample@dept.example", email_verified: true, hd: "dept.example" };
  const registration = signIn(["dept.example"], claims, email);
  expect(registration.hint).toBe("sample@dept.example");
  const identity = await registration.complete();
  expect(Object.keys(identity).sort()).toEqual(["expires", "issued", "subject"]);
  for (const change of [{ email: "another@dept.example" }, { email_verified: false }]) {
    await expect(signIn(["dept.example"], { ...claims, ...change }, email).complete()).rejects.toThrow("identity");
  }
  await expect(signIn(undefined, { email: claims.email }, email).complete()).rejects.toThrow("identity");
  const subjectOnly = signIn(undefined, {});
  expect(subjectOnly.hint).toBeNull();
  await expect(subjectOnly.complete()).resolves.toMatchObject({ subject: "fixture-subject" });
});
