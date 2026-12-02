# ローカル E2E プラットフォームの導入

## まず1件試す

Git、Node.js 24.6.0、npm 11.5.1、FFmpeg（libx264）と ffprobe を用意します。ターミナルで `ffmpeg -version` と `ffprobe -version` が通ることを確認してください。Lakda のリポジトリで次を実行します。

```sh
npm ci
npm run platform:setup
npm run platform
```

端末に表示された URL を開くと、配送案内の受入条件を確認できます。「第1回を開始」で Chromium が同梱のページを開き、質問を押して回答の表示を確かめます。合格後に「ケースの結果・操作ログ」を開くと、その回の記録に移れます。サンプルには manual-bb のエクスポートを同梱しています。

録画を見るときは、操作ログの画面で「元の動画の保存場所」を開き、「このPCから動画を選ぶ」で表示された MP4 を指定します。選んだ動画がこの回の記録と一致すると、画面内で再生できます。

Ctrl+C で終了します。もう一度 `npm run platform` を実行すると、同じ版の履歴を開けます。サンプルの記録は Lakda の `.lakda/platform-demo/<コミット>/` に保存します。

「システム構成図」では、見本の箱や接続線を選んで理由・出典・指摘を読めます。自分の構成は「構成ファイルを開く」で読み込みます。コンソール自身の構成図は `/architecture?system=lakda` から直接開けます。

「操作の流れ」で工程を選ぶと、担当リポジトリと設計上の接続を確認できます。「操作・役割・工程を追加」では独自の役割も入力でき、編集した構成を JSON で保存できます。大きな図は100%で開きます。名前や役割で要素を探すか、「全体を表示」で位置関係を確認できます。[構成の記入例と通信観測の読み方](../../docs/spec/e2e-platform/SPEC-09-DOMAIN-COVERAGE.md)

## 操作画面の Google SSO と認証アプリ

ローカルコンソールの操作者ごとに、Google アカウントと認証アプリを登録できます。起動時に選んだ認証はコンソールの画面、実行開始 API、過去の結果の閲覧に適用されます。テスト対象製品のログインは製品側で管理します。

| 起動コマンド | コンソールを開く手順 |
| --- | --- |
| `npm run platform` | 両方とも既定でオフ。そのまま開く |
| `npm run platform -- --sso` | 許可した Google アカウントでログイン |
| `npm run platform -- --auth` | 認証アプリの6桁のコードを入力 |
| `npm run platform -- --sso --auth` | Google でログインし、続いて6桁のコードを入力 |

製品の設定ファイルに `"access": { "sso": true, "auth": true }` のように保存できます。起動引数が優先されます。たとえば `npm run platform -- --config ../my-product/platform.json --no-sso` で、その起動だけ SSO をオフにできます。Auth は `--no-auth` でオフにできます。変更は再起動時に反映されます。

### 初回の準備

1. いずれかを有効にすると、コンソールの URL は `https://localhost:18872/` になります。ブラウザーが信頼し、SAN に `localhost` がある証明書と対応する秘密鍵を PEM 形式で用意します。`LAKDA_CONSOLE_TLS_CERT` と `LAKDA_CONSOLE_TLS_KEY` に、それぞれのファイルの絶対パスを設定します。認証用 Cookie を扱うため、同じ PC の `localhost` では信頼するサービスを使ってください。
2. コンソールの実行ユーザーだけが読み書きできるディレクトリを Git の管理範囲外に用意し、認証設定の JSON ファイルを置きます。`LAKDA_CONSOLE_CREDENTIALS` にその絶対パスを設定します。次は Google SSO と認証アプリを併用する設定例です。

   ```json
   {
     "googleClientId": "<Google のウェブアプリ用クライアント ID>",
     "googleClientSecret": "<クライアントシークレット>",
     "operators": [
       { "id": "alice", "googleSubject": "<Alice の確認済み sub>" },
       { "id": "bob", "googleSubject": "<Bob の確認済み sub>" }
     ]
   }
   ```

   `id` は英数字・ハイフン・アンダースコア64文字以内の、変更しない利用者 ID です。`googleSubject` は Google の署名済み ID トークンで確認した本人の `sub` を指定します。単独利用者用の従来の JSON（最上位の `googleSubject` または `totpSecret`）も利用者 ID `operator` として読み込みます。

   **所属ドメインで許可する場合**は、同じ認証設定ファイルで `operators` の代わりに許可するドメインを指定します。次の例では、2つのドメインのいずれかに所属すると Google が確認した利用者が登録・ログインできます。

   ```json
   {
     "googleClientId": "<Google のウェブアプリ用クライアント ID>",
     "googleClientSecret": "<クライアントシークレット>",
     "googleAllowedEmailDomains": ["example.org", "team.example.net"]
   }
   ```

   ドメインは大文字・小文字を区別せず、名前全体で照合します。サブドメインを許可するには、その名前も列挙してください。`operators` と `googleAllowedEmailDomains` を併記すると、個別アカウントとドメインの両方を照合します。Google Workspace では確認済みメールアドレスのドメインと Google が証明した所属ドメイン（`hd`）が一致する必要があります。`gmail.com` を単独で指定すると、個人用 Gmail アカウントも広く許可されます。

3. SSO では Google Cloud の承認済みリダイレクト URI に `https://localhost:18872/auth/google/callback` を登録します。`--port` でポートを変える場合は、登録した URI も合わせます。[Google の OpenID Connect 設定手順](https://developers.google.com/identity/openid-connect/openid-connect)
4. `--sso --auth` で起動し、ログイン画面の「新規登録」を開きます。メールアドレスを入力して「Googleで新規登録」を押し、同じアカウントで本人確認を済ませます。次に「登録を開始」で自分の認証アプリに QR を読み込むか、表示された鍵を手入力します。アプリに表示される6桁コードで登録を確定し、表示された10個の回復コードを認証アプリとは別の場所に保管します。以後は「Googleでログイン」の後に6桁コードを入力します。「認証アプリを使えない場合」から未使用の回復コードでもログインできます。
5. Auth 単独では、個別に設定した利用者が登録済みの認証アプリを使えます。利用者が複数いる場合は `id` とコードを入力します。`googleAllowedEmailDomains` を指定した構成は、所属確認のため SSO を有効にして起動してください。最初から Google を使わない場合は、各利用者の `totpSecret` に専用の20バイトの乱数（Base32・大文字32文字）を用意し、同じ鍵を本人のアプリに登録します。方式は SHA-1、6桁、30秒です。下のコマンドは単独利用者用の JSON を新規作成します。

   ```sh
   node --input-type=module -e "import {Secret} from 'otpauth'; import {writeFileSync} from 'node:fs'; writeFileSync(process.env.LAKDA_CONSOLE_CREDENTIALS,JSON.stringify({totpSecret:new Secret({size:20}).base32}),{flag:'wx',mode:0o600})"
   ```

### 回復コード・セッションの管理

機種変更は「二要素認証の設定」から、本人確認後10分以内に「認証アプリを変更」で始めます。現在の認証コードか未使用の回復コードを入力してください。回復コードでログインした直後はそのまま進めます。新しい端末で QR コードを読み取るかキーを手入力し、6桁を確認して変更を確定します。この時点で以前の端末と回復コード、本人の他のログインが失効します。新しく表示される10個の回復コードを保管してください。

ログイン後の「二要素認証の設定」から回復コードを再発行できます。本人確認から10分以内に、新しい認証コードか未使用の回復コードを入力してください。以前の回復コードと本人の他のログインは失効します。1回使ったコードは再利用できません。同じ利用者で認証に5回連続で失敗すると15分間待機します。セッションはログアウト、再起動、または最長1時間で終了し、Google の ID トークンの期限が先ならその時点で終了します。

認証設定の隣に `<設定ファイル名>.mfa.sqlite` と `<設定ファイル名>.mfa.key` が作られます。DB には暗号化した TOTP 鍵、回復コードのハッシュ、失敗回数、使用済み時間枠を利用者別に保存します。以前の単独設定で消費したコードの時間枠も初回に引き継ぎます。暗号鍵と DB は同じ登録の一組として保護してください。コード使用前のバックアップに戻すと使用記録も巻き戻ります。通常の再起動や認証方式の切り替えでは両方のファイルを保持します。

## 自分の製品で第1回を始める

1. **設定を作る。** 以下は製品を Lakda と同じ親ディレクトリの `my-product` にチェックアウトした例です。Lakda のルートで実行してください。既存の設定は上書きしません。

   ```sh
   npm run platform -- --init ../my-product/platform.json
   ```

2. **テスト対象を登録する。** 作成した設定で製品名と、配信するビルド、版の照合記録の場所を指定します。配信対象は `index.html` と同じディレクトリの HTML・CSS・JS です。`baseUrl` はケースのレビュー時に決めた `http://127.0.0.1:<ポート>/` に合わせます。

   | 設定 | 指定するもの |
   | --- | --- |
   | `target.directory` | 製品の配信ファイルがあるディレクトリ |
   | `architecture`（任意） | 「システム構成図」で最初に開く `aym.architecture/v1` の JSON・YAML。設定ファイルからの相対パスを指定します |
   | `target.binding` | 製品のビルド記録。対象の製品 ID、コミット、環境 ID、ビルドの SHA-256 を持つ `qeg-build/v1` ファイル |
   | `target.observation` | 同じ版・環境で、配信した各ファイルとディスク上の各ファイルの SHA-256 を記録した JSON |
   | `suites[].checkout` | 上記コミットを指す製品の Git チェックアウト |
   | `suites[].scenarios` | チェックアウト配下にある manual-bb のエクスポート先。ここだけは `checkout` からの相対パス |
   | `suites[].featureSpec`、`suites[].manualCaseSet` | エクスポートに使った仕様とケース集。ケース名と受入条件を画面に表示するために使います |
   | `store` | 製品の実行履歴・録画・表示用 HTML の保存先。対象版や登録ケースを切り替える際は新しい保存先を指定します |

   ほかの相対パスは設定ファイルがあるディレクトリを基準にします。録画ツールを PATH に追加できない場合は、設定の最上位に `ffmpeg`、`ffprobe` の絶対パスを指定できます。

3. **レビューしたケースを用意する。** エクスポート済みならそのディレクトリを指定します。新規の場合は製品側で承認した binding とその SHA-256 を使い、製品のルートで次を実行します。

   ```sh
   bb-harness export-e2e --feature-spec qa/feature.json --manual-case-set qa/cases.json --binding qa/case-binding.json --approved-binding-sha256 <承認記録のSHA-256> --out qa/exports
   ```

   ケース設計の例は [feature.json](feature.json)、[cases.json](cases.json)、[binding.json](binding.json) にあります。ひな形の `target.binding` は配信ビルドの記録です。上の `--binding` は操作と期待値の対応を記録します。

4. **コンソールを開く。** Lakda のルートから起動し、表示された URL で対象製品・版・受入条件を確認して開始します。初回は第1回の予定から始まり、実行後は製品概要に結果が表示されます。

   ```sh
   npm run platform -- --config ../my-product/platform.json
   ```

### 配信ビルドの記録形式

製品で記録した値を使います。以下は上記のひな形が読み込むキーです。

```json
{
  "bindingVersion": "qeg-build/v1",
  "target": {
    "projectId": "my-product",
    "revision": "<製品の40桁のGitコミット>",
    "environmentId": "local-qa",
    "buildId": "sha256:<ファイル一覧のSHA-256>"
  }
}
```

```json
{
  "productId": "my-product",
  "revision": "<同じGitコミット>",
  "environment": "local-qa",
  "files": {
    "index.html": {
      "servedSha256": "<配信されたバイト列のSHA-256>",
      "diskSha256": "<配信元ファイルのSHA-256>"
    }
  }
}
```

`files` には配信する全ファイルを列挙します。ファイル名順に「名前・半角空白・64桁の小文字 SHA-256・LF」を連結した UTF-8 文字列の SHA-256 が `buildId` の値です。起動時に両方の記録と実ファイルを照合します。[ローカル実行画面の仕様](../../docs/spec/e2e-platform/SPEC-08-LOCAL-EXECUTION-UI.md)を参照してください。

### 起動時に困ったとき

製品概要の「検証範囲を見る」から、スイートの最新回で確認できた振る舞いを開けます。実行結果の「この回の検証範囲」は選んだ回を表示します。製品を登録するときは、設定の `suites` の各項目に `"coverageMap": "対象製品のマップ.json"` を指定してください。製品 ID・対象コミット・環境が一致するマップを使用します。[マップの記入方法](../../docs/spec/e2e-platform/SPEC-09-DOMAIN-COVERAGE.md)

| 症状 | 確認すること |
| --- | --- |
| Chromium またはビルドが見つからない | Lakda のルートで `npm ci`、`npm run platform:setup` を実行する |
| ffmpeg または ffprobe が見つからない | 両方を含む FFmpeg の bin を PATH に追加して端末を開き直す |
| 画面ポートが使用中 | `npm run platform -- --port 18873` で画面のポートを変更する。製品用のポートはレビュー済みの URL で固定される |
| チェックアウトや配信ファイルの版が一致しない | 製品の `git rev-parse HEAD`、配信記録、登録したケースの版を確認する |
