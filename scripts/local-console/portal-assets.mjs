import { readFile } from "node:fs/promises";
import { URL } from "node:url";

const root = new URL("../../vendor/portal-auth-ui/", import.meta.url);
const styles = new Map([["/assets/fonts.css", "fonts.css"], ["/assets/article.css", "article.css"], ["/web/assets/mfa.css", "mfa.css"]]);
const fontPath = /^\/assets\/(fonts\/noto-sans-jp-[a-f0-9]{64}\.woff2)$/;

export async function servePortalAuthAsset(req, res, path) {
  const font = fontPath.exec(path)?.[1];
  const file = font ?? styles.get(path);
  if (!file) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return true;
  }
  try {
    const bytes = await readFile(new URL(file, root));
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
