import { readFileSync } from "node:fs";
import { URL } from "node:url";
import QRCode from "qrcode";
import { TOTP } from "otpauth";

export const loginPath = "/auth/login", settingsPath = "/web/security", proofPath = "/auth/mfa", recoveryPath = proofPath + "/recovery";
export const startPath = settingsPath + "/totp/start", confirmPath = settingsPath + "/totp/confirm", renewPath = settingsPath + "/totp/recovery";
export const logoutForm = '<form method="post" action="/auth/logout"><button>ログアウト</button></form>';
const settingsLink = '<a href="/web/security">二要素認証の設定</a> ';
export const retryLink = '<p><a href="/auth/login">ログインに戻る</a></p>';

export function withLogout(document, hasFactors) {
  return document.replace(/(?:<\/body>\s*)?(?:<\/html>\s*)?$/i, ending => (hasFactors ? settingsLink : "") + logoutForm + ending);
}

const templates = new Map(["login", "mfa", "enroll", "recovery-codes"].map(name =>
  [name, readFileSync(new URL("./portal-ui/" + name + ".html", import.meta.url), "utf8")]));
function render(name, fields) {
  return templates.get(name).replace(/\{\{(\w+)\}\}/g, (_, key) => fields[key]);
}
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = value => value.replace(/[&<>"']/g, char => entities[char]);

export function googleLoginPage(csrf, register = false, hasDomains = false) {
  if (register) {
    const email = '<label>メールアドレス<input type="email" name="email" autocomplete="email" required></label>';
    const hint = hasDomains ? "登録が許可されたドメインのメールアドレスを入力し、次の画面で同じ Google アカウントを選んでください。" :
      "利用する Google アカウントのメールアドレスを入力してください。";
    return authPage('<h1>新規登録</h1><p>' + hint + '</p>' +
      form("/auth/register", email, "Googleで新規登録", csrf) +
      '<p><a href="/auth/login">登録済みの方はログイン</a></p>');
  }
  return render("login", { csrf: escape(csrf) });
}

export function registrationError(hasDomains) {
  const account = hasDomains ? "登録が許可されたドメインのメールアドレス" : "利用するメールアドレス";
  return '<h1>新規登録</h1><p role="alert">登録を完了できませんでした。' + account +
    'を入力し、同じ Google アカウントを選んでください。</p>' +
    '<p><a href="/auth/register">メールアドレスを入力し直す</a></p>' + retryLink;
}
export function authPage(body, status) {
  const title = body.match(/^<h1>([^<]+)<\/h1>/)?.[1] ?? "ログイン";
  const content = body.startsWith("<h1>") ? body.replace("<h1>", '<h1 class="login-title">') :
    '<h1 class="login-title">' + title + '</h1>' + (status >= 400 ? '<div role="alert">' + body + '</div>' : body);
  return render("mfa", { title, content });
}

function form(path, fields, button, csrf) {
  return '<form method="post" action="' + path + '" class="login-form">' +
    (csrf ? '<input type="hidden" name="csrf" value="' + escape(csrf) + '">' : "") + fields +
    '<button type="submit" class="login-submit">' + button + '</button></form>';
}
const authLogout = form("/auth/logout", "", "ログアウト");
function otpField(invalid = false) {
  const hint = invalid ? ' aria-invalid="true" aria-describedby="code-error" autofocus' : "";
  return '<label>認証アプリの6桁のコード<input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" minlength="6" pattern="[0-9]{6}" required' + hint + '></label>';
}

export function proofPage(recovery, needsId, signedIn) {
  const account = needsId ? '<label>利用者 ID<input name="operator" autocomplete="username" required maxlength="64"></label>' : "";
  const heading = recovery ? '<h1>回復コード</h1><p>登録時に保存した未使用のコードを入力してください。</p>' :
    '<h1>認証コードを入力</h1><p>Google Authenticatorなどの認証アプリを開いてください。</p>';
  const field = recovery ? '<label>回復コード<input name="code" type="text" inputmode="text" autocomplete="one-time-code" maxlength="39" required></label>' : otpField();
  const alternate = recovery ? '<p><a href="/auth/mfa">6桁コードで認証</a></p>' : '<p><a href="/auth/mfa/recovery">認証アプリを使えない場合</a></p>';
  return heading + form(recovery ? recoveryPath : "/auth/totp", account + field, "ログイン") + alternate + (signedIn ? authLogout : "");
}

export function settingsPage(session, recent) {
  const enroll = session.stage === "enroll";
  let body = enroll ? '<h1>二要素認証を設定</h1><p>操作画面を開くには、認証アプリを登録してください。</p>' :
    '<h1>二要素認証</h1><p>認証アプリで保護されています。</p>';
  if (!recent) {
    body += '<p>設定を変更するには、ログアウトしてもう一度ログインしてください。</p>';
  } else if (enroll) {
    if (session.seed) body += form(confirmPath, otpField(), "登録を確定", session.csrf) +
      '<p>登録キーを保存し忘れた場合は、登録をやり直してください。</p>';
    body += form(startPath, "", session.seed ? "新しい QR コードでやり直す" : "登録を開始", session.csrf);
  } else {
    const currentProof = session.usedRecovery ? "" :
      '<label>現在の認証コードまたは未使用の回復コード<input name="code" autocomplete="one-time-code" maxlength="39" required></label>';
    body += '<h2>認証アプリを変更</h2><p>新しい端末の6桁を確認すると、以前の端末、回復コード、他のログインは無効になります。</p>' +
      form(startPath, currentProof, "認証アプリを変更", session.csrf) + '<h2>回復コード</h2>';
    body += '<p>新しい認証コード、または未使用の回復コードを入力してください。再発行すると、他のログインと以前の回復コードが無効になります。</p>' +
      form(renewPath, '<label>認証コードまたは回復コード<input name="code" type="text" inputmode="text" autocomplete="one-time-code" maxlength="39" required></label>',
        "回復コードを再発行", session.csrf);
  }
  return body + (enroll ? "" : '<p><a href="/">コンソールへ</a></p>') + authLogout;
}

function qrSvg(uri) {
  const { modules } = QRCode.create(uri, { errorCorrectionLevel: "M" });
  const quietZone = 4, side = modules.size + 2 * quietZone, pixels = side * Math.max(4, Math.ceil(256 / side));
  let path = "";
  for (let row = 0; row < modules.size; row++) {
    let col = 0;
    while (col < modules.size) {
      if (!modules.get(row, col)) { col++; continue; }
      const start = col;
      while (col < modules.size && modules.get(row, col)) col++;
      const width = col - start;
      path += "M" + (start + quietZone) + " " + (row + quietZone) + "h" + width + "v1h-" + width + "z";
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="mfa-qr-title" aria-describedby="mfa-qr-description" width="' +
    pixels + '" height="' + pixels + '" viewBox="0 0 ' + side + ' ' + side + '" shape-rendering="crispEdges">' +
    '<title id="mfa-qr-title">認証アプリ登録用 QR コード</title><desc id="mfa-qr-description">認証アプリで読み取って登録します。読み取れない場合は、この後のセットアップキーを手入力してください。</desc>' +
    '<rect width="' + side + '" height="' + side + '" fill="#fff"/><path d="' + path + '" fill="#000"/></svg>';
}

export function enrollPage(id, seed, csrf, replacing) {
  const uri = new TOTP({ issuer: "Lakda", label: id, secret: seed, algorithm: "SHA1", digits: 6, period: 30 }).toString();
  return render("enroll", { title: replacing ? "認証アプリを変更" : "認証アプリを登録",
    instructions: replacing ? "新しい端末の認証アプリで次のQRコードを読み取ってください。変更を確定するまでは以前の端末を使えます。" :
      "Google Authenticatorなどで「QRコードをスキャン」を選び、次のQRコードを読み取ってください。",
    qr: qrSvg(uri), account: escape("Lakda " + id), seed: escape(seed), form: form(confirmPath, otpField(), replacing ? "変更を確定" : "登録を確定", csrf) });
}

export function enrollmentRetryPage(csrf, retry, replacing) {
  const message = retry ? "時間をおいて、認証アプリに表示される新しい6桁のコードを入力してください。" :
    "コードを確認できませんでした。認証アプリに現在表示されている6桁のコードを入力し直してください。";
  return '<h1>' + (replacing ? "認証アプリを変更" : "認証アプリを登録") + '</h1><p role="alert" id="code-error">' + message + '</p>' +
    form(confirmPath, otpField(true), replacing ? "変更を確定" : "登録を確定", csrf) + '<p><a href="/web/security">設定へ戻る</a></p>';
}

export function recoveryCodesPage(codes, destination = "/") {
  return render("recovery-codes", {
    destination: escape(destination),
    list: codes.map(code => '<li><code>' + escape(code) + '</code></li>').join(""),
    downloadUrl: "data:text/plain;charset=utf-8," + encodeURIComponent(codes.join("\n") + "\n"),
  });
}
