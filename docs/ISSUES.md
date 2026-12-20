# 課題管理

このリポジトリの未対応課題を残しておくファイル。新しい課題は下に追記する。
対応が終わったらチェックを入れるか、対応内容を書いて閉じる。

## ポーリング悪用によるDoS対策（サーバー側リクエスト制限）

- 起票: 2026-12-21
- 状態: 未対応

### 背景

- バフ管理ツールのポーリング間隔は `appsettings.json` の `Trpg:PollingIntervalSeconds`（既定2秒）で設定可能。
- JS側には下限0.5秒・不正値時の2秒フォールバックがあるが、クライアント側の処理は書き換え可能なため、対策にはならない。極端に短い間隔で叩かれればDoSになりうる。
- サーバー側でリクエストを制限する必要がある。

### 方針（決定済み 2026-12-21）

- サイト全体にIISの動的IP制限（`dynamicIpSecurity`）をかける。
- ASP.NET Core側の `/Trpg/Api` 限定レート制限は一旦やらない。
- 同時接続数制限も一旦なし（同時リクエスト数制限のみ）。
- `denyAction` は `Forbidden`（403）でよい。

### 設定案

`web.config` の `system.webServer` 内に入れる。

```xml
<security>
  <dynamicIpSecurity enableLoggingOnlyMode="true" denyAction="Forbidden">
    <!-- 同時リクエスト数：1IPあたり20まで -->
    <denyByConcurrentRequests enabled="true" maxConcurrentRequests="20" />
    <!-- リクエスト頻度：1秒間に30回を超えたら遮断対象 -->
    <denyByRequestRate enabled="true" maxRequests="30"
                       requestIntervalInMilliseconds="1000" />
  </dynamicIpSecurity>
</security>
```

- まず `enableLoggingOnlyMode="true"`（ログのみ）で様子見し、問題なければ `false` にして実際に遮断する。
- ポーリングは既定2秒間隔（毎分30回）なので通常利用は引っかからない想定。ただしページ読み込み時は画像やCSSなどのアセットでリクエストが集中するため、ログを見て閾値を調整する。

### 経緯

- 2026-12-21に上記設定の `web.config` を一度コミットした（`913ec3f`）が、ユーザーの指示で削除済み（`7a2d238`）。
- 現状リポジトリには入っていない。再導入時はこのメモの設定を使う。

### 前提・手順

- IISに役割サービスが必要: クライアントWindowsでは「IPセキュリティ」、Windows Serverでは「IPおよびドメインの制限」。
- ユーザーは2026-12-21に機能を見つけ、サーバーノードの「機能の委任」で「IPアドレスおよびドメインの制限」を読み取り/書き込みに設定済み。
- セクションがロックされていると500.19エラーになる。その場合は「機能の委任」の設定を確認する。

### 未対応チェックリスト

- [ ] `web.config` 再導入と発行確認
- [ ] ログのみモードで誤検知確認（ページ読み込み時のアセット集中に注意、閾値調整）
- [ ] `enableLoggingOnlyMode="false"` 化
- [ ] 必要なら同時接続数制限・ASP.NET Core側レート制限を再検討
