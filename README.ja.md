# SayLoud

[![Chrome ウェブストア](https://img.shields.io/chrome-web-store/v/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=Chrome%20%E3%82%A6%E3%82%A7%E3%83%96%E3%82%B9%E3%83%88%E3%82%A2&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)
[![Chrome ウェブストアのユーザー数](https://img.shields.io/chrome-web-store/users/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=%E3%83%A6%E3%83%BC%E3%82%B6%E3%83%BC&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)

[English](README.md) · [中文](README.zh.md) · **日本語**

SayLoud は Chrome で Web ページと PDF を読み上げる拡張機能です。すべての音声で現在読んでいる文をハイライトし、単語タイミングに対応した音声（ブラウザ音声、ブラウザ内で動く Kokoro 82M モデル、タイムスタンプ対応クラウドサービス）では発音中の単語もリアルタイムにハイライトします。

![SayLoud で Web ページを読み上げている画面](assets/reading.png)

## できること

- **邪魔にならない幅 28px の操作バー。** ツールバーのアイコンをクリックすると、画面右端にスリムなバーがスライド表示されます。残り時間の進捗リング、再生／一時停止、前の文／次の文、再生速度、字幕ウィンドウ、設定ショートカット、閉じるボタンにすぐ手が届きます。
- **DOM を汚さない 2 層ハイライト。** CSS Custom Highlight API（`::highlight()`）で文と単語を塗り分けるため、複雑な SPA ページのレイアウトを崩しません。
- **クリックした文からすぐ再生。** 速度（`0.5×–3×`）と音量（`0–150%`、ローカルモデルとクラウド音声はブースト対応）は再生中の文にその場で反映されます。
- **内蔵 PDF リーダー。** オンライン上の論文（`arxiv.org/pdf/…` のような拡張子のない URL も含む）やローカルの PDF を開き、1 ページ目の抽出が終わった瞬間から読み上げを開始します。`arXiv` の余白透かしや文字化けグリフの除去、行折り返しの結合、サムネイル・目次・全文検索・パスワード付き PDF に対応しています。
- **別タブでも途切れず、自動スクロールと最前面字幕に対応。** タブを切り替えて作業しても再生は継続します。手動スクロールした瞬間に自動スクロールが一時停止し、**位置に戻る**ボタンを表示します。Document Picture-in-Picture による**フローティング字幕ウィンドウ**を他のアプリの手前に常時表示できます。
- **インストール直後から利用可能。** ブラウザ標準の音声ならアカウントも API キーもネット接続も不要です。

## 3 つの読み上げエンジン

| | 必要なもの | プライバシー | 単語ハイライト |
|---|---|---|---|
| **ブラウザの音声** | なし | 完全ローカル ── OS／ブラウザの音声合成を使用 | 対応（ブラウザの単語イベント） |
| **このデバイス（ローカルモデル）** | 初回のみ `325.5 MB` のダウンロード | 完全ローカル ── ブラウザ内で推論完結 | **対応（モデルのトークン継続時間から実測）** |
| **クラウドサービス** | 自分の API キー | ブラウザから選択したサービスへ直接送信 | **タイムスタンプ対応サービスで対応**（他は文単位） |

### このデバイスで実行（Kokoro 82M）

「モデル」タブから **Kokoro 82M**（`FP32`、`325.5 MB`、Apache-2.0）を一度ダウンロードすると、英語（`en-US`、`en-GB`）、中国語（`zh-CN`）、日本語（`ja`）の計 **41 種類の音声**をオフラインで利用できます。各音声ファイルは初回使用時にオンデマンドで取得されます。

テキスト前処理は Rust からコンパイルされた専用の WebAssembly Worker（`crates/phonemize`）で実行されます。WeText FST による数値・日付の正規化に加え、日本語の `lindera`（UniDic 辞書）形態素解析、中国語の `jieba` 分かち書きと声調変化（連声・児化）、英語の CMU 辞書 + NRL 規則を内蔵し、タイムスタンプ付き ONNX モデルの `durations` 出力と照合することで、通信ゼロ・API キー不要で正確な単語ハイライトを実現します。

実行先は **WebGPU**（利用可能な場合の推奨）または **WASM（CPU）** から選択でき、ダウンロード元は**自動（推奨）**、**Hugging Face**、**ModelScope**、**カスタムミラー**（`http://` / `https://`）に対応しています。

<img src="assets/panel-models.png" width="320" alt="Models タブ：ダウンロードソース、単語ハイライト対応の Kokoro 82M FP32、実行デバイス">

### クラウドサービス（BYOK）

自分の API キーを設定すると、ブラウザから以下のサービスへ直接接続できます。

- **DashScope（阿里云百炼）** ── `CosyVoice`（v3 以降は単語タイミング対応）および `Qwen-TTS`（北京 `cn-beijing`／シンガポール `ap-southeast-1` リージョン）
- **火山引擎豆包 TTS** ── Volcano Engine Doubao（単語タイミング対応の `seed-tts-1.0`、文単位の `seed-tts-2.0`）
- **OpenAI 互換** ── 任意の `/v1/audio/speech` エンドポイント（ローカルの **Kokoro-FastAPI** サーバーや `/dev/captioned_speech` の単語タイミング、追加ヘッダー指定にも対応）
- **ElevenLabs** ── `with-timestamps` エンドポイントによる単語ハイライトに対応
- **Azure Speech** ── Speech SDK WebSocket 経由のストリーミング合成と単語境界タイミングに対応

認証情報は端末内の `chrome.storage.local` にのみ保存されます。合成済み音声を端末に保存する**ローカル音声キャッシュ**（初期状態で有効、上限 `50 / 100 / 200 / 500 MB`、初期値 `200 MB`）により、同じ文の再再生は待ち時間ゼロ・追加コストゼロで行えます。

<img src="assets/panel-settings.png" width="320" alt="Settings タブ：音声サービス一覧">

## PDF と論文の読み上げ

Chrome 標準の PDF ビューアは拡張機能からテキスト要素を扱えないため、SayLoud は **EmbedPDF（PDFium WebAssembly）** ベースの専用リーダーを内蔵しています。

![SayLoud で PDF を読み上げている画面](assets/pdf.png)

PDF は次の 3 通りの方法で開けます。

1. **開いている PDF タブでツールバーのアイコンをクリック** ── `.pdf` で終わる URL だけでなく、`https://arxiv.org/pdf/1706.03762` のような拡張子のない論文 URL も `document.contentType` から自動判別します。
2. **「設定」で「PDFをSayLoudで開く」をオンにする** ── 動的リダイレクトルールにより、`http(s)` の PDF リンクを自動的に SayLoud リーダーで開きます。
3. **ローカルの PDF ファイルを選択** ── リーダー内のファイル選択から手元の PDF を開けます（パスワード付き PDF にも対応）。

ページごとのテキスト抽出が完了し次第エンジンへ順次追加されるため、長い論文でも 1 ページ目からすぐに読み上げが始まります。文分割の前に `arXiv` の縦書き透かしや未定義グリフのごみを除去し、行末のソフトラップを結合、`Fig. 1` や `3.14` などのピリオドでの誤分割を防ぎ、文境界に合わせてハイライト矩形を描画します。なお、読み上げは PDF 内部のテキスト順序に従うため、段組みページでは順序が前後する場合があります。

## 使い方

1. Web ページまたは PDF を開き、ツールバーの **SayLoud** アイコンをクリックします。クリックするまで、閲覧中のページにスクリプトは一切注入されません。
2. 右端のバーで再生を押すか、ページ上の読みたい文を直接クリックして読み上げを始めます。
3. サイドパネルの**読み上げ**タブで進捗確認や音量・速度・**自動スクロール**の切り替えができ、**設定**タブで音声の検索・選択（単語タイミング対応バッジ付き）、表示言語（**English**、**中文**、**日本語**、ブラウザに従う）、キャッシュ上限、PDF 自動オープンを設定できます。

<img src="assets/panel-reading.png" width="320" alt="Reading タブ：音量、速度、自動スクロール、読み上げセッション">

操作バーの字幕ボタンを押すと、他のウィンドウや別アプリの上に常時表示できるフローティング字幕ウィンドウが開きます。

<img src="assets/caption.png" width="420" alt="フローティング字幕ウィンドウ：現在の文と位置を表示">

## プライバシーと権限

SayLoud はバックエンドサーバーを持たず、アカウント登録やテレメトリ収集も一切行いません。

- **インストール時の全サイト権限ゼロ。** ビルド時に `<all_urls>` を除外しており、アイコンをクリックしたタブにのみ `activeTab` でアクセスします。
- **ローカルモードは端末内で完結。** ブラウザ音声とオンデバイス Kokoro 82M では、本文テキストがネットワークへ送信されることはありません（モデル取得時も選択したミラーから静的ファイルのみをダウンロードします）。
- **必要なときだけのオプション権限。** 実行時にホスト権限を求めるのは、Volcengine を設定するとき（CORS プリフライト制約による `openspeech.bytedance.com`）と、PDF の自動リダイレクトをオンにしたとき（オフにすると権限も解放されます）の 2 つのみです。

詳細は [PRIVACY.md](PRIVACY.md) をご覧ください。

## インストール

**Chrome 116 以降**が必要です。

自動更新される [Chrome ウェブストア](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh) からのインストールを推奨します。

ストア公開前のプレリリースや自作ビルドの zip を試す場合：

1. `chrome://extensions` を開き、**デベロッパーモード**をオンにします。
2. [Releases](https://github.com/hr3lxphr6j/sayloud/releases) の **Assets** から `sayloud-<version>-chrome.zip` をダウンロードし、`chrome://extensions` ページへドラッグ＆ドロップします（うまくいかない場合は任意のフォルダーへ展開し、**パッケージ化されていない拡張機能を読み込む**から `manifest.json` のあるフォルダーを選択してください）。

ソースからのビルド方法（Node.js 22+、pnpm 9+、`wasm32-unknown-unknown` ターゲット付きの Rust ツールチェーン、`wasm-pack`）は [CONTRIBUTING.md](CONTRIBUTING.md) に記載しています。

## ライセンス

MIT。アーキテクチャ、テスト構成、音素化パイプラインの詳細は [CONTRIBUTING.md](CONTRIBUTING.md) および [`crates/phonemize/README.md`](crates/phonemize/README.md) を参照してください。
