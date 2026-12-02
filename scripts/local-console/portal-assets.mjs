import { readFile } from "node:fs/promises";
import { URL } from "node:url";

const root = new URL("../../vendor/portal-auth-ui/", import.meta.url);
const styles = new Map([
  ["/assets/fonts.css", new URL("fonts.css", root)],
  ["/assets/article.css", new URL("article.css", root)],
  ["/web/assets/mfa.css", new URL("mfa.css", root)],
  ["/web/assets/console-auth.css", new URL("./portal-ui/console-auth.css", import.meta.url)],
]);
const fontPath = /^\/assets\/(fonts\/noto-sans-jp-[a-f0-9]{64}\.woff2)$/;

export async function servePortalAuthAsset(req, res, path) {
  const font = fontPath.exec(path)?.[1];
  const file = font ? new URL(font, root) : styles.get(path);
  if (!file) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return true;
  }
  try {
    const bytes = await readFile(file);
    res.writeHead(200, {
      "Content-Type": font ? "font/woff2" : "text/css; charset=utf-8",
      "Content-Length": bytes.length,
      "Cache-Control": font ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff"
    }).end(req.method === "HEAD" ? undefined : bytes);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    res.writeHead(404).end();
  }
  return true;
}
