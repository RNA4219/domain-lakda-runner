import QRCode from "qrcode";
import { TOTP } from "otpauth";

export const loginPath = "/auth/login", settingsPath = "/web/security", proofPath = "/auth/mfa", recoveryPath = proofPath + "/recovery";
export const startPath = settingsPath + "/totp/start", confirmPath = settingsPath + "/totp/confirm", renewPath = settingsPath + "/totp/recovery";
export const googleLink = '<a href="/auth/google">Google でログイン</a>';
export const logoutForm = '<form method="post" action="/auth/logout"><button>ログアウト</button></form>';
const settingsLink = '<a href="/web/security">二要素認証の設定</a> ';
export const retryLink = '<p><a href="/auth/login">ログインに戻る</a></p>';

export function withLogout(document, hasFactors) {
  return document.replace(/(?:<\/body>\s*)?(?:<\/html>\s*)?$/i, ending => (hasFactors ? settingsLink : "") + logoutForm + ending);
}

export function authPage(body) {
  return '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lakda ログイン</title><main><h1>Lakda コンソール</h1>' + body + '</main></html>';
}

function form(path, fields, button, csrf) {
  return '<form method="post" action="' + path + '">' +
    (csrf ? '<input type="hidden" name="csrf" value="' + csrf + '">' : "") + fields + '<button>' + button + '</button></form>';
}

const otpField = '<label>認証アプリの6桁のコード <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>';
export function proofPage(recovery, needsId) {
  const account = needsId ? '<label>利用者 ID <input name="operator" autocomplete="username" required maxlength="64"></label> ' : "";
  const field = recovery ? '<label>回復コード <input name="code" autocomplete="one-time-code" maxlength="39" required></label>' : otpField;
  return form(recovery ? recoveryPath : "/auth/totp", account + field, "ログイン") +
    (recovery ? '<a href="/auth/mfa">認証アプリでログイン</a>' : '<a href="/auth/mfa/recovery">認証アプリを使えない場合</a>');
}

export function settingsPage(session, recent) {
  if (!recent) return "設定を変更するには、もう一度ログインしてください。" + logoutForm;
  if (session.stage === "enroll") return '<h2>認証アプリを登録</h2><p>操作画面を開くには、認証アプリを登録してください。</p>' +
    (session.seed ? form(confirmPath, otpField, "登録を確定", session.csrf) : "") +
    form(startPath, "", session.seed ? "新しい QR コードでやり直す" : "登録を開始", session.csrf) + logoutForm;
  return '<h2>二要素認証の設定</h2><p>新しい認証コード、または未使用の回復コードで再発行できます。他のログインと以前の回復コードは失効します。</p>' +
    form(renewPath, '<label>認証コードまたは回復コード <input name="code" autocomplete="one-time-code" maxlength="39" required></label>',
      "回復コードを再発行", session.csrf) + '<a href="/">コンソールに戻る</a>' + logoutForm;
}

export async function enrollPage(id, seed, csrf) {
  const uri = new TOTP({ issuer: "Lakda", label: id, secret: seed, algorithm: "SHA1", digits: 6, period: 30 }).toString();
  const qr = await QRCode.toDataURL(uri, { width: 240, errorCorrectionLevel: "M" });
  return '<h2>認証アプリを登録</h2><p>QR コードを読み取るか、手動入力用の鍵を登録してください。</p>' +
    '<img width="240" height="240" alt="認証アプリ登録用 QR コード" src="' + qr + '"><p>手動入力用の鍵 <code>' + seed + '</code></p>' +
    form(confirmPath, otpField, "登録を確定", csrf) + logoutForm;
}

export function recoveryCodesPage(codes) {
  return '<h2>回復コードを保存</h2><p>各コードは1回だけ使えます。認証アプリとは別の場所で保管してください。</p><ul>' +
    codes.map(code => '<li><code>' + code + '</code></li>').join("") + '</ul><a href="/">保存してコンソールへ</a>';
}
