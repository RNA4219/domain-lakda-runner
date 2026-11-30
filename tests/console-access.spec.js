import { expect, test } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Secret, TOTP } from "otpauth";
import { accessOptions, loadConsoleAccess } from "../scripts/local-console/access-settings.mjs";
import { aggregate, discover } from "../scripts/e2e-ci-results.mjs";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const save = (path, value) => writeFile(path, JSON.stringify(value));
const read = async path => JSON.parse(await readFile(path, "utf8"));

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}

// 過去の実行記録を登録した製品で、録画ツールを起動せずに実際の閲覧画面・APIを検証する。
async function registeredProduct(dir) {
  const sample = resolve("examples/e2e-platform"), checkout = resolve(".");
  const revision = (await exec("git", ["rev-parse", "HEAD"])).stdout.trim();
  const baseUrl = "http://127.0.0.1:" + await freePort() + "/";
  const scenarios = join(dir, "exports");
  await cp(join(sample, "exports"), scenarios, { recursive: true });
  const caseDir = join(scenarios, "TC-SHIPPING");
  const sequence = join(caseDir, "action-sequence.json");
  await save(sequence, { ...await read(sequence), baseUrl });
  const manifest = await read(join(caseDir, "manifest.json"));
  manifest.filesSha256["action-sequence.json"] = hash(await readFile(sequence));
  await save(join(caseDir, "manifest.json"), manifest);
  const plan = await discover(checkout, relative(checkout, scenarios), baseUrl, "local-fixture");
  const overview = { productId: "shipping-demo", name: "配送", revision, environment: "local-fixture" };
  const record = { index: "index.json", qegDir: "qeg", caseDir, manualCaseSet: join(sample, "cases.json"),
    featureSpec: join(sample, "feature.json"), suiteName: "配送" };
  await mkdir(join(dir, "qeg"));
  await save(join(dir, "index.json"), { ...aggregate(plan, []), executionOrigin: "local", localRunId: "shipping",
    localRunAttempt: 1, runtimeSha: revision, callerSha: revision });
  await save(join(dir, "sources.json"), { overview, records: [record] });
  const directory = join(sample, "site"), sha = hash(await readFile(join(directory, "index.html")));
  await save(join(dir, "observation.json"), { ...overview, files: { "index.html": { servedSha256: sha, diskSha256: sha } } });
  await save(join(dir, "binding.json"), { target: { projectId: overview.productId, revision,
    environmentId: overview.environment, buildId: "sha256:" + hash("index.html " + sha + "\n") } });
  await save(join(dir, "catalog.json"), { schema: "lakda/surface-catalog/v1", product: overview.productId, version: revision,
    environment: overview.environment, revision: "r1", screens: [], apis: [], relations: [], publication: { screens: [], apis: [] } });
  const config = join(dir, "config.json");
  await save(config, { baseUrl, store: "history", sources: "sources.json", ffmpeg: "unused", ffprobe: "unused",
    target: { directory, binding: "binding.json", observation: "observation.json" }, suites: [{ id: "shipping", checkout, scenarios }] });
  return config;
}

async function testCertificate(secrets) {
  const cert = join(secrets, "cert.pem"), key = join(secrets, "key.pem");
  const openssl = process.platform === "win32" ? join(process.env.ProgramFiles, "Git/usr/bin/openssl.exe") : "openssl";
  await exec(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-keyout", key, "-out", cert]);
  return { cert, key };
}

async function withConsole({ config, port, credentials, cert, key, sso, auth }, check) {
  const child = spawn(process.execPath, ["--import", pathToFileURL(resolve("tests/fixtures/console-google.mjs")).href,
    "scripts/e2e-local-console.mjs", "--config", config, "--port", String(port), sso ? "--sso" : "--no-sso", auth ? "--auth" : "--no-auth"], {
    env: { ...process.env, LAKDA_CONSOLE_CREDENTIALS: credentials, LAKDA_CONSOLE_TLS_CERT: cert, LAKDA_CONSOLE_TLS_KEY: key }, windowsHide: true });
  const closed = once(child, "close");
  let output = "";
  child.stderr.on("data", bytes => { output += bytes; });
  try {
    await Promise.race([once(child.stdout, "data"), closed.then(() => { throw Error("Console exited: " + output); })]);
    await check();
  } finally { child.kill(); await closed; }
}

async function googleCallback(api, origin, sub, invalid = "") {
  const begin = await api.get(origin + "/auth/google", { maxRedirects: 0 });
  const dest = new URL(begin.headers().location);
  expect(dest.origin).toBe("https://accounts.google.com");
  expect(dest.searchParams.get("redirect_uri")).toBe(origin + "/auth/google/callback");
  expect(dest.searchParams.get("code_challenge_method")).toBe("S256");
  const url = new URL("/auth/google/callback", origin);
  url.searchParams.set("state", invalid === "state" ? "wrong" : dest.searchParams.get("state"));
  url.searchParams.set("code", Buffer.from(JSON.stringify({ sub, invalid, nonce: invalid === "nonce" ? "other" : dest.searchParams.get("nonce"),
    challenge: dest.searchParams.get("code_challenge") })).toString("base64url"));
  return api.get(url.href, { maxRedirects: 0 });
}

test("省略時は両方オフ。設定値の型、未知のキー、認証に必要な設定を検証する", async () => {
  expect(accessOptions()).toEqual({ sso: false, auth: false });
  expect((await loadConsoleAccess(accessOptions(), 80)).origin).toBe("http://127.0.0.1");
  expect(accessOptions({ sso: true, auth: true }, { auth: false })).toEqual({ sso: true, auth: false });
  for (const invalid of [null, [], { sso: "false" }, { otp: false }]) expect(() => accessOptions(invalid)).toThrow();
  for (const options of [{ sso: true }, { auth: true }]) await expect(loadConsoleAccess(options, 18500, {})).rejects.toThrow(/CREDENTIALS/);
});

test("CLI の4通りで画面・API、Googleの本人確認、コード再利用、ログアウトを検証する", async ({ browser }) => {
  test.setTimeout(90_000);
  const workspace = resolve(".lakda");
  await mkdir(workspace, { recursive: true });
  const dir = await mkdtemp(join(workspace, "console-access-test-"));
  const secrets = await mkdtemp(join(tmpdir(), "lakda-console-test-"));
  try {
    const config = await registeredProduct(dir);
    const { cert, key } = await testCertificate(secrets);
    const secret = new Secret({ size: 20 }), totp = new TOTP({ secret });
    for (const [sso, auth] of [[false, false], [true, false], [false, true], [true, true]]) {
      await test.step("sso=" + sso + ", auth=" + auth, async () => {
        const port = await freePort();
        if (sso && auth) {
          const product = await read(config);
          product.suites[0].surfaceCatalog = "catalog.json";
          await save(config, product);
        }
        const origin = (sso || auth ? "https://localhost:" : "http://127.0.0.1:") + port;
        const credentials = join(secrets, "operator-" + sso + "-" + auth + ".json");
        await save(credentials, { googleClientId: "fixture-client", googleClientSecret: "fixture-client-secret", googleSubject: "operator", totpSecret: secret.base32 });
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        try { await withConsole({ config, port, credentials, cert, key, sso, auth }, async () => {
          const page = await context.newPage(), api = context.request;
          if (sso || auth) {
            expect((await api.get(origin + "/api/suites")).status()).toBe(401);
            expect((await api.post(origin + "/api/runs/shipping/2")).status()).toBe(401);
            await page.goto(origin + "/architecture");
            await expect(page).toHaveURL(origin + "/auth/login");
            const postCode = code => api.post(origin + "/auth/totp", { headers: { Origin: origin }, form: { code }, maxRedirects: 0 });
            if (sso) {
              expect((await postCode(totp.generate())).status()).toBe(auth ? 401 : 404);
              for (const invalid of ["state", "nonce", "iat", "aud", "auth_time", "at_hash"]) {
                expect((await googleCallback(api, origin, "operator", invalid)).status()).toBe(401);
              }
              expect((await googleCallback(api, origin, "other")).status()).toBe(401);
              expect((await googleCallback(api, origin, "operator")).status()).toBe(303);
              if (auth) expect((await api.get(origin + "/api/suites")).status()).toBe(403);
            } else expect((await api.get(origin + "/auth/google", { maxRedirects: 0 })).status()).toBe(404);
            if (auth) {
              await page.goto(origin + "/auth/login");
              expect((await postCode("invalid")).status()).toBe(401);
              const code = totp.generate();
              await page.getByLabel("認証アプリの6桁のコード").fill(code);
              const submitted = page.waitForResponse(response => response.url() === origin + "/auth/totp");
              await page.getByRole("button", { name: "ログイン" }).click();
              expect((await submitted).status()).toBe(303);
              if (!sso) expect((await postCode(code)).status()).toBe(401);
            }
          }
          expect((await api.get(origin + "/api/suites")).status()).toBe(200);
          await page.goto(origin + "/run");
          if (sso || auth) {
            await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
            if (sso && auth) {
              await expect(page.getByRole("heading", { name: "画面・API のテスト実行" })).toBeVisible();
              await page.getByRole("link", { name: "画面・API の到達状況", exact: true }).click();
              await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
            }
            const cookie = (await context.cookies(origin))[0];
            expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: "Lax", domain: "localhost" });
            expect((await api.post(origin + "/auth/logout", { headers: { Origin: "https://example.invalid" } })).status()).toBe(403);
            await page.getByRole("button", { name: "ログアウト" }).click();
            await expect(page).toHaveURL(origin + "/auth/login");
            expect((await api.get(origin + "/api/suites")).status()).toBe(401);
            expect((await api.get(origin + "/api/suites", { headers: { Cookie: cookie.name + "=" + cookie.value } })).status()).toBe(401);
          } else await expect(page.getByRole("button", { name: "ログアウト" })).toHaveCount(0);
        }); } finally { await context.close(); }
      });
    }
  } finally {
    await rm(secrets, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("2人が別々に登録し、本人の回復コードだけを消費・再発行して Auth 単独でも再ログインできる", async ({ browser }) => {
  test.setTimeout(90_000);
  await mkdir(resolve(".lakda"), { recursive: true });
  const product = await mkdtemp(resolve(".lakda", "console-enroll-"));
  const secrets = await mkdtemp(join(tmpdir(), "lakda-enroll-"));
  const contexts = [];
  async function client() {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    contexts.push(context);
    return context;
  }
  try {
    const config = await registeredProduct(product), tls = await testCertificate(secrets);
    const credentials = join(secrets, "users.json"), port = await freePort(), origin = "https://localhost:" + port;
    await save(credentials, { googleClientId: "fixture-client", googleClientSecret: "fixture-client-secret",
      operators: [{ id: "alice", googleSubject: "first-sub" }, { id: "bob", googleSubject: "second-sub" }] });
    let replacement;
    const postRecovery = (ctx, code, operator) => ctx.request.post(origin + "/auth/mfa/recovery", {
      headers: { Origin: origin }, form: operator ? { code, operator } : { code }, maxRedirects: 0 });
    await withConsole({ config, port, credentials, ...tls, sso: true, auth: true }, async () => {
      async function enroll(sub) {
        const ctx = await client(), page = await ctx.newPage();
        expect((await googleCallback(ctx.request, origin, sub)).headers().location).toBe("/web/security");
        const blocked = await ctx.request.get(origin + "/api/suites");
        expect(blocked.status()).toBe(403);
        expect((await blocked.json()).details.mfa).toBe("enrollment_required");
        expect((await ctx.request.post(origin + "/web/security/totp/start", { headers: { Origin: origin }, form: {} })).status()).toBe(403);
        await page.goto(origin + "/web/security");
        await page.getByRole("button", { name: "登録を開始" }).click();
        await expect(page.getByRole("img", { name: "認証アプリ登録用 QR コード" })).toHaveAttribute("src", /^data:image\/png;base64,/);
        const seed = await page.locator("code").innerText();
        await page.getByLabel("認証アプリの6桁のコード").fill(new TOTP({ secret: seed }).generate());
        await page.getByRole("button", { name: "登録を確定" }).click();
        await expect(page.getByRole("heading", { name: "回復コードを保存" })).toBeVisible();
        const codes = await page.locator("li code").allInnerTexts();
        expect(new Set(codes).size).toBe(10);
        expect((await ctx.request.get(origin + "/api/suites")).status()).toBe(200);
        return { ctx, codes, seed };
      }
      const alice = await enroll("first-sub"), bob = await enroll("second-sub");
      expect(alice.seed === bob.seed).toBe(false);
      const next = await client();
      expect((await googleCallback(next.request, origin, "first-sub")).headers().location).toBe("/auth/mfa");
      expect((await postRecovery(next, bob.codes[0])).status()).toBe(401);
      expect((await postRecovery(next, alice.codes[0])).status()).toBe(303);
      const retry = await client();
      await googleCallback(retry.request, origin, "first-sub");
      expect((await postRecovery(retry, alice.codes[0])).status()).toBe(401);
      const settings = await next.newPage();
      await settings.goto(origin + "/web/security");
      await settings.getByLabel("認証コードまたは回復コード").fill(alice.codes[1]);
      await settings.getByRole("button", { name: "回復コードを再発行" }).click();
      await expect(settings.locator("li code")).toHaveCount(10);
      replacement = await settings.locator("li code").first().innerText();
      expect((await alice.ctx.request.get(origin + "/api/suites")).status()).toBe(401);
      expect((await bob.ctx.request.get(origin + "/api/suites")).status()).toBe(200);
      await googleCallback(retry.request, origin, "first-sub");
      expect((await postRecovery(retry, alice.codes[2])).status()).toBe(401);
    });
    await withConsole({ config, port, credentials, ...tls, sso: false, auth: true }, async () => {
      const next = await client(), page = await next.newPage();
      await page.goto(origin + "/auth/login");
      await page.getByRole("link", { name: "認証アプリを使えない場合" }).click();
      await page.getByLabel("利用者 ID").fill("alice");
      await page.getByLabel("回復コード").fill(replacement);
      await page.getByRole("button", { name: "ログイン" }).click();
      expect((await next.request.get(origin + "/api/suites")).status()).toBe(200);
    });
  } finally {
    for (const context of contexts) await context.close();
    await rm(secrets, { recursive: true, force: true });
    await rm(product, { recursive: true, force: true });
  }
});
