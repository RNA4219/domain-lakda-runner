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
import QRCode from "qrcode";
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

function googleReplyUrl(origin, dest, sub, invalid = "") {
  expect(dest.origin).toBe("https://accounts.google.com");
  expect(dest.searchParams.get("redirect_uri")).toBe(origin + "/auth/google/callback");
  expect(dest.searchParams.get("code_challenge_method")).toBe("S256");
  const url = new URL("/auth/google/callback", origin);
  url.searchParams.set("state", invalid === "state" ? "wrong" : dest.searchParams.get("state"));
  url.searchParams.set("code", Buffer.from(JSON.stringify({ sub, invalid, nonce: invalid === "nonce" ? "other" : dest.searchParams.get("nonce"),
    challenge: dest.searchParams.get("code_challenge") })).toString("base64url"));
  return url.href;
}

async function googleCallback(api, origin, sub, invalid = "", entry = "/auth/google") {
  const begin = await api.get(origin + entry, { maxRedirects: 0 });
  const reply = googleReplyUrl(origin, new URL(begin.headers().location), sub, invalid);
  return api.get(reply, { maxRedirects: 0 });
}

async function checkPortalLayout(page, name) {
  const card = page.locator("body.login-page > main.login-main > section.login-card");
  await expect(card.locator("h1.login-title")).toBeVisible();
  await expect(card.locator(".login-brand")).toHaveText("Lakda");
  const mark = card.locator(".login-brand .lakda-mark");
  await expect(mark).toBeVisible();
  expect(await mark.evaluate(el => el.ownerDocument.defaultView.getComputedStyle(el, "::before").clipPath)).toMatch(/^polygon\(/);
  await expect(card.locator("form.login-form button.login-submit").first()).toBeVisible();
  for (const [width, height] of [[1280, 800], [390, 844], [320, 640]]) {
    await page.setViewportSize({ width, height });
    const layout = await card.evaluate(async el => {
      const doc = el.ownerDocument;
      await doc.fonts.ready;
      const rect = el.getBoundingClientRect();
      return { cardWidth: rect.width, center: rect.left + rect.width / 2,
        viewport: doc.documentElement.clientWidth, scrollWidth: doc.documentElement.scrollWidth,
        fontLoaded: [...doc.fonts].some(face => face.family.includes("Noto Sans JP") && !face.family.includes("Fallback") && face.status === "loaded") };
    });
    expect(layout.fontLoaded).toBe(true);
    expect(layout.cardWidth).toBeLessThanOrEqual(440);
    expect(layout.center).toBeCloseTo(layout.viewport / 2, 0);
    expect(layout.scrollWidth).toBe(layout.viewport);
    if (width !== 320) {
      const file = test.info().outputPath(name + "-" + width + ".png");
      await page.screenshot({ path: file });
      await test.info().attach(name + "-" + width, { path: file, contentType: "image/png" });
    }
  }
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
            const destination = "/architecture?system=lakda";
            await page.goto(origin + destination);
            const loginUrl = origin + "/auth/login?returnTo=" + encodeURIComponent(destination);
            await expect(page).toHaveURL(loginUrl);
            const postCode = code => api.post(origin + "/auth/totp", { headers: { Origin: origin }, form: { code }, maxRedirects: 0 });
            if (sso) {
              const googleEntry = await page.getByRole("button", { name: "Googleでログイン" }).locator("..").getAttribute("action");
              if (!auth) {
                await checkPortalLayout(page, "google-login");
                const styles = await api.get(origin + "/assets/article.css");
                expect(hash(await styles.body())).toBe("2ef10d761eb5d3ca5847659931d594191207025f2bedc8749abc4765d8dbdfac");
                await page.emulateMedia({ forcedColors: "active" });
                const loginButton = page.getByRole("button", { name: "Googleでログイン" });
                await loginButton.hover();
                expect(await loginButton.evaluate(el => {
                  const style = el.ownerDocument.defaultView.getComputedStyle(el);
                  return style.color !== style.backgroundColor;
                })).toBe(true);
                await page.emulateMedia({ forcedColors: "none" });
                expect((await api.get(origin + "/assets/fonts/noto-sans-jp-" + "0".repeat(64) + ".woff2")).status()).toBe(404);
                const csrf = await page.locator('input[name="csrf"]').inputValue();
                const start = (site, token) => api.post(origin + "/auth/google", { headers: { Origin: site }, form: { csrf: token }, maxRedirects: 0 });
                expect((await start("https://example.invalid", csrf)).status()).toBe(403);
                expect((await start(origin, "invalid")).status()).toBe(403);
                await page.route("https://accounts.google.com/**", route => route.fulfill({ contentType: "text/html", body: "Google fixture" }));
                await page.getByRole("button", { name: "Googleでログイン" }).click();
                await expect(page).toHaveURL(/^https:\/\/accounts\.google\.com\//);
                expect((await start(origin, csrf)).status()).toBe(403);
              }
              expect((await postCode(totp.generate())).status()).toBe(auth ? 401 : 404);
              for (const invalid of ["state", "nonce", "iat", "aud", "auth_time", "at_hash"]) {
                expect((await googleCallback(api, origin, "operator", invalid)).status()).toBe(401);
              }
              expect((await googleCallback(api, origin, "other")).status()).toBe(401);
              const callback = await googleCallback(api, origin, "operator", "", googleEntry);
              expect(callback.status()).toBe(303);
              expect(callback.headers().location).toBe(auth ? "/auth/mfa" : destination);
              if (auth) expect((await api.get(origin + "/api/suites")).status()).toBe(403);
            } else expect((await api.get(origin + "/auth/google", { maxRedirects: 0 })).status()).toBe(404);
            if (auth) {
              await page.goto(sso ? origin + "/auth/mfa" : loginUrl);
              if (!sso) await checkPortalLayout(page, "authenticator");
              expect((await postCode("invalid")).status()).toBe(401);
              const code = totp.generate();
              await page.getByLabel("認証アプリの6桁のコード").fill(code);
              const submitted = page.waitForResponse(response => new URL(response.url()).pathname === "/auth/totp");
              await page.getByRole("button", { name: "ログイン" }).click();
              expect((await submitted).status()).toBe(303);
              await expect(page).toHaveURL(origin + destination);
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

test("許可ドメインの利用者がメールから新規登録し、次回は登録済みの認証アプリでログインする", async ({ browser }) => {
  test.setTimeout(60_000);
  await mkdir(resolve(".lakda"), { recursive: true });
  const product = await mkdtemp(resolve(".lakda", "console-domains-"));
  const secrets = await mkdtemp(join(tmpdir(), "lakda-domains-"));
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const config = await registeredProduct(product);
    const tls = await testCertificate(secrets);
    const port = await freePort(), origin = "https://localhost:" + port;
    const domainPolicy = { googleClientId: "fixture-client", googleClientSecret: "fixture-client-secret",
      googleAllowedEmailDomains: ["example.org"] };
    const credentials = join(secrets, "domain.json");
    await save(credentials, domainPolicy);
    await expect(loadConsoleAccess({ sso: false, auth: true }, port, { LAKDA_CONSOLE_CREDENTIALS: credentials }))
      .rejects.toThrow(/Google SSO/);
    const page = await context.newPage(), api = context.request;

    // フォームを実際に送信し、Google へ移動する手前の応答から固定の callback を返す。
    async function submitGoogle(path, button, sub, email) {
      const formAction = await page.getByRole("button", { name: button }).locator("..").getAttribute("action");
      const url = new URL(formAction, origin).href;
      expect(new URL(url).pathname).toBe(path);
      await page.route(url, route => route.fulfill({ contentType: "text/html", body: "" }), { times: 1 });
      const [form] = await Promise.all([
        page.waitForRequest(request => request.url() === url && request.method() === "POST"),
        page.getByRole("button", { name: button }).click(),
      ]);
      const start = await api.fetch(form, { maxRedirects: 0 });
      expect(start.status()).toBe(303);
      const destination = new URL(start.headers().location);
      expect(destination.searchParams.get("login_hint")).toBe(email);
      return page.goto(googleReplyUrl(origin, destination, sub));
    }

    async function register(sub, email = "member@example.org", entry = "/auth/login") {
      await page.goto(origin + entry);
      await page.getByRole("link", { name: "新規登録" }).click();
      expect(new URL(page.url()).pathname).toBe("/auth/register");
      await expect(page.getByText(/登録が許可されたドメイン/)).toBeVisible();
      await page.getByLabel("メールアドレス").fill(email);
      return submitGoogle("/auth/register", "Googleで新規登録", sub, email);
    }

    await withConsole({ config, port, credentials, ...tls, sso: true, auth: true }, async () => {
      for (const path of ["/web/security", "/auth/mfa"]) {
        await page.goto(origin + path);
        await expect(page).toHaveURL(origin + "/auth/login" + (path === "/web/security" ? "?returnTo=%2Fweb%2Fsecurity" : ""));
      }
      for (const sub of ["external-member", "unverified-member", "different-workspace"]) {
        expect((await googleCallback(api, origin, sub)).status()).toBe(401);
        expect((await api.get(origin + "/api/suites")).status()).toBe(401);
      }
      // Google で選んだ別のアカウントも、入力したメールと同じ許可ドメインに属する。
      expect((await register("another-member")).status()).toBe(401);
      expect((await api.get(origin + "/api/suites")).status()).toBe(401);

      const destination = "/run?suite=shipping&attempt=2";
      expect((await register("external-member", "member@example.net", destination)).status()).toBe(401);
      await expect(page.getByRole("alert")).toContainText("登録が許可されたドメイン");
      await page.getByRole("link", { name: "メールアドレスを入力し直す" }).click();
      await page.getByLabel("メールアドレス").fill("member@example.org");
      await submitGoogle("/auth/register", "Googleで新規登録", "domain-member", "member@example.org");
      await expect(page).toHaveURL(origin + "/web/security");
      const blocked = await api.get(origin + "/api/suites");
      expect(blocked.status()).toBe(403);
      expect((await blocked.json()).details.mfa).toBe("enrollment_required");
      await page.getByRole("button", { name: "登録を開始" }).click();
      const totp = new TOTP({ secret: await page.locator("pre").innerText() });
      const codeInput = page.getByLabel("認証アプリの6桁のコード");
      const wrongCode = ["000000", "111111", "222222", "333333"].find(token => totp.validate({ token, window: 1 }) === null);
      await codeInput.fill(wrongCode);
      await page.getByRole("button", { name: "登録を確定" }).click();
      await expect(page.getByRole("heading", { name: "認証アプリを登録" })).toBeVisible();
      await expect(codeInput).toBeFocused();
      await expect(codeInput).toHaveAccessibleDescription(/6桁のコードを入力し直して/);
      await codeInput.fill(totp.generate());
      await page.getByRole("button", { name: "登録を確定" }).click();
      await expect(page.getByRole("heading", { name: "回復コードを保存" })).toBeVisible();
      expect((await api.get(origin + "/api/suites")).status()).toBe(200);
      const codes = await page.locator(".mfa-recovery li code").allTextContents();
      expect(new Set(codes).size).toBe(10);
      const pendingDownload = page.waitForEvent("download");
      await page.getByRole("link", { name: "回復コードをダウンロード" }).click();
      const download = await pendingDownload;
      expect(download.suggestedFilename()).toBe("lakda-recovery-codes.txt");
      const contents = await readFile(await download.path(), "utf8");
      expect(contents === codes.join("\n") + "\n").toBe(true);
      await download.delete();
      await expect(page.getByRole("heading", { name: "回復コードを保存" })).toBeVisible();
      await page.getByRole("link", { name: "控えたのでコンソールへ進む" }).click();
      await expect(page).toHaveURL(origin + destination);
      await page.getByRole("button", { name: "ログアウト" }).click();
      await expect(page).toHaveURL(origin + "/auth/login");

      await register("domain-member");
      await expect(page).toHaveURL(origin + "/auth/mfa");
      await page.getByRole("button", { name: "ログアウト" }).click();
      await submitGoogle("/auth/google", "Googleでログイン", "domain-member", null);
      await expect(page).toHaveURL(origin + "/auth/mfa");
      expect((await api.get(origin + "/api/suites")).status()).toBe(403);
      // 同じ30秒内に再ログインしても、登録確定に使ったコードを再利用しない。
      await page.getByLabel("認証アプリの6桁のコード").fill(totp.generate({ timestamp: Date.now() + 30_000 }));
      await page.getByRole("button", { name: "ログイン" }).click();
      await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      expect((await api.get(origin + "/api/suites")).status()).toBe(200);
    });

    await withConsole({ config, port, credentials, ...tls, sso: true, auth: false }, async () => {
      expect((await googleCallback(api, origin, "external-member")).status()).toBe(401);
      expect((await googleCallback(api, origin, "domain-member")).headers().location).toBe("/");
      for (const value of ["https://example.org/run", "//example.org/run", "/api/suites", "/auth/logout"]) {
        const entry = "/auth/google?returnTo=" + encodeURIComponent(value);
        expect((await googleCallback(api, origin, "domain-member", "", entry)).headers().location).toBe("/");
      }
      expect((await api.get(origin + "/api/suites")).status()).toBe(200);
    });

    const listed = join(secrets, "operators.json");
    await save(listed, { ...domainPolicy, operators: [
      { id: "member", googleSubject: "domain-member" }, { id: "external", googleSubject: "external-member" },
    ] });
    await withConsole({ config, port, credentials: listed, ...tls, sso: true, auth: true }, async () => {
      for (const sub of ["external-member", "another-member"]) {
        expect((await googleCallback(api, origin, sub)).status()).toBe(401);
        expect((await api.get(origin + "/api/suites")).status()).toBe(401);
      }
      const member = await googleCallback(api, origin, "domain-member");
      expect(member.status()).toBe(303);
      expect(member.headers().location).toBe("/web/security");
    });
  } finally {
    await context.close();
    await rm(secrets, { recursive: true, force: true });
    await rm(product, { recursive: true, force: true });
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
    let replacement, newApp;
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
        await page.setViewportSize({ width: 320, height: 640 });
        await page.goto(origin + "/web/security");
        await page.getByRole("button", { name: "登録を開始" }).click();
        const qr = page.getByRole("img", { name: "認証アプリ登録用 QR コード" });
        await expect(qr).toHaveAttribute("viewBox", /^0 0 \d+ \d+$/);
        const seed = await page.locator("pre").innerText();
        const account = await page.locator("ol code").innerText();
        const uri = new TOTP({ issuer: "Lakda", label: account.slice("Lakda ".length), secret: seed }).toString();
        const expected = QRCode.create(uri, { errorCorrectionLevel: "M" }).modules;
        // Sample the center of every SVG module, including the white quiet zone.
        const matches = await qr.evaluate((svg, { size, bits }) => {
          const path = svg.querySelector("path"), point = svg.createSVGPoint();
          if (svg.viewBox.baseVal.width !== size + 8 || svg.viewBox.baseVal.height !== size + 8) return false;
          for (let y = -4; y < size + 4; y++) {
            for (let x = -4; x < size + 4; x++) {
              point.x = x + 4.5;
              point.y = y + 4.5;
              const black = y >= 0 && y < size && x >= 0 && x < size && Boolean(bits[y * size + x]);
              if (path.isPointInFill(point) !== black) return false;
            }
          }
          return true;
        }, { size: expected.size, bits: Array.from(expected.data) });
        expect(matches).toBe(true);
        expect(await qr.evaluate(el => el.ownerDocument.documentElement.scrollWidth === el.ownerDocument.documentElement.clientWidth)).toBe(true);
        await page.getByLabel("認証アプリの6桁のコード").fill(new TOTP({ secret: seed }).generate());
        await page.getByRole("button", { name: "登録を確定" }).click();
        await expect(page.getByRole("heading", { name: "回復コードを保存" })).toBeVisible();
        const codes = await page.locator(".mfa-recovery li code").allInnerTexts();
        expect(await page.locator(".mfa-recovery").evaluate(el => el.ownerDocument.documentElement.scrollWidth === el.ownerDocument.documentElement.clientWidth)).toBe(true);
        expect(new Set(codes).size).toBe(10);
        expect((await ctx.request.get(origin + "/api/suites")).status()).toBe(200);
        return { ctx, codes, seed };
      }
      const alice = await enroll("first-sub"), bob = await enroll("second-sub");
      expect(alice.seed === bob.seed).toBe(false);
      const existing = await alice.ctx.newPage();
      await existing.goto(origin + "/web/security");
      const changeForm = existing.getByRole("button", { name: "認証アプリを変更" }).locator("..");
      const startChange = await alice.ctx.request.post(origin + "/web/security/totp/start", { headers: { Origin: origin },
        form: { csrf: await changeForm.locator('[name="csrf"]').inputValue() } });
      expect(startChange.status()).toBe(401);
      await changeForm.getByLabel("現在の認証コードまたは未使用の回復コード").fill(alice.codes[9]);
      await changeForm.getByRole("button").click();
      await expect(existing.getByRole("heading", { name: "認証アプリを変更" })).toBeVisible();
      await existing.getByRole("link", { name: "設定へ戻る" }).click();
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
      const renewed = await settings.locator("li code").allInnerTexts();
      expect((await alice.ctx.request.get(origin + "/api/suites")).status()).toBe(401);
      expect((await bob.ctx.request.get(origin + "/api/suites")).status()).toBe(200);
      await googleCallback(retry.request, origin, "first-sub");
      expect((await postRecovery(retry, alice.codes[2])).status()).toBe(401);
      expect((await postRecovery(retry, renewed[0])).status()).toBe(303);
      const change = await retry.newPage();
      await change.goto(origin + "/web/security");
      await change.getByRole("button", { name: "認証アプリを変更" }).click();
      await expect(change.getByRole("heading", { name: "認証アプリを変更" })).toBeVisible();
      await checkPortalLayout(change, "change-authenticator");
      newApp = new TOTP({ secret: await change.locator("pre").innerText() });
      const input = change.getByLabel("認証アプリの6桁のコード");
      const wrong = ["000000", "111111", "222222", "333333"].find(token => newApp.validate({ token, window: 1 }) === null);
      await input.fill(wrong);
      await change.getByRole("button", { name: "変更を確定" }).click();
      await expect(input).toBeFocused();
      expect((await next.request.get(origin + "/api/suites")).status()).toBe(200);
      await input.fill(newApp.generate());
      await change.getByRole("button", { name: "変更を確定" }).click();
      await expect(change.locator("li code")).toHaveCount(10);
      replacement = await change.locator("li code").first().innerText();
      expect((await next.request.get(origin + "/api/suites")).status()).toBe(401);
      expect((await bob.ctx.request.get(origin + "/api/suites")).status()).toBe(200);
      await googleCallback(next.request, origin, "first-sub");
      expect((await postRecovery(next, renewed[1])).status()).toBe(401);
    });
    await withConsole({ config, port, credentials, ...tls, sso: false, auth: true }, async () => {
      const next = await client(), page = await next.newPage();
      await page.goto(origin + "/run?suite=shipping&attempt=2");
      await page.getByRole("link", { name: "認証アプリを使えない場合" }).click();
      await page.getByLabel("利用者 ID").fill("alice");
      await page.getByLabel("回復コード").fill(replacement);
      await page.getByRole("button", { name: "ログイン" }).click();
      await expect(page).toHaveURL(origin + "/run?suite=shipping&attempt=2");
      expect((await next.request.get(origin + "/api/suites")).status()).toBe(200);
      await page.getByRole("button", { name: "ログアウト" }).click();
      await page.getByLabel("利用者 ID").fill("alice");
      await page.getByLabel("認証アプリの6桁のコード").fill(newApp.generate({ timestamp: Date.now() + 30_000 }));
      await page.getByRole("button", { name: "ログイン" }).click();
      expect((await next.request.get(origin + "/api/suites")).status()).toBe(200);
    });
  } finally {
    for (const context of contexts) await context.close();
    await rm(secrets, { recursive: true, force: true });
    await rm(product, { recursive: true, force: true });
  }
});
