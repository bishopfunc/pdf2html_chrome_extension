# pdf2html

PDF だけで公開されている論文を、arXiv の HTML 版のような HTML に変換して読む Chrome 拡張。
段組みを 1 段の本文に並べ直し、数式は KaTeX で描いて TeX の文字列をコピーできるようにする。

状態：開発中（Chrome Web Store にはまだ出していない）。
機能ごとの状態は [docs/features.md](docs/features.md) にある。

## 機能

録画は、履歴、ログイン、ほかの拡張のない使い捨てのプロファイル（シークレットウィンドウと同じ状態）の Chromium に、この拡張だけを入れて撮った。
録画は Attention で撮った。
段組みの録画は、Attention が 1 段組みなので LLaMA で撮り、arXiv HTML、ar5iv と比べる画像は LLaMA と DPO で撮った。
録画と画像は、どれも変換した表示を撮ったものである。

- Attention：Ashish Vaswani ほか、[Attention Is All You Need](https://arxiv.org/abs/1706.03762v7)、2017、arXiv の[非独占の配布許可](https://arxiv.org/licenses/nonexclusive-distrib/1.0/license.html)
- LLaMA：Hugo Touvron ほか、[LLaMA: Open and Efficient Foundation Language Models](https://arxiv.org/abs/2302.13971v1)、2023、[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- DPO：Rafael Rafailov ほか、[Direct Preference Optimization: Your Language Model is Secretly a Reward Model](https://arxiv.org/abs/2305.18290v3)、2023、[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

録画のない機能（字と図の大きさなど）と、機能ごとの状態は [docs/features.md](docs/features.md) にある。
撮り直すには `npm run record` を流す（[scripts/record-demos.ts](scripts/record-demos.ts)）。

### ワンクリック変換

PDF を開いたタブでツールバーのアイコンを押すと、進捗バーの後に、変換した論文が GitHub Pages の表示用のページで開く。
表示用のページは通常の Web ページなので、翻訳の拡張も使える。
録画では、Playwright がツールバーを押せないので、アイコンを押したときと同じ処理を service worker から呼んでいる。

![PDF のタブからアイコンを押し、変換した論文が開くまで](docs/media/one-click.gif)

### 段組みと読み順の復元

2 段組みのページ（録画の前半）を、人が読む順の 1 段の本文に並べ直す（後半）。

![2 段組みの PDF のページと、1 段に並べ直した同じ節](docs/media/layout.gif)

### 目次と見出し

見出しと節の番号を保ち、目次の項目を押すとその節へ移る。

![目次の項目を押して節へ移る](docs/media/toc.gif)

### 数式の TeX 化

数式は KaTeX で描き、別行数式の「TeX をコピー」で TeX をコピーできる。
PDF の字形から TeX を組み立てられなかった数式は、画像で出す（画像の数式は TeX をコピーできない）。

![別行数式の「TeX をコピー」を押す](docs/media/math.gif)

### 図と表

図は表示の大きさに合わせた画像で、セルの境界を見分けられる表は HTML の表で出す。

![図と表](docs/media/figures.gif)

### 参考文献のカード

引用にマウスを載せると、参考文献の項目をカードで出す。
参考文献の一覧の項目を押しても、同じカードを出す。
カードの「Google Scholar で検索」で、その項目を検索でき、「引用をコピー」で項目の文をコピーできる。

![引用にマウスを載せて参考文献のカードを出し、引用をコピーする](docs/media/references.gif)

## arXiv HTML、ar5iv との違い

[arXiv HTML](https://info.arxiv.org/about/accessible_HTML.html) と [ar5iv](https://ar5iv.labs.arxiv.org/) は、arXiv に投稿された TeX のソースを LaTeXML で HTML にする。
pdf2html は TeX のソースを使わず、PDF から組み立てるので、arXiv の外の論文も読める。
その代わり、ソースから作る 2 つのほうが、数式と表は元の論文に忠実になりやすい。
次の表の、arXiv HTML と ar5iv の目次と引用の欄は、2026-12-06 に LLaMA の HTML で確かめた。

| | pdf2html | arXiv HTML | ar5iv |
|---|---|---|---|
| 変換の元 | 論文の PDF | arXiv に投稿された TeX のソース | arXiv に投稿された TeX のソース |
| 読める論文 | Chrome のタブで開ける PDF（学会のサイトの論文、PC に保存した PDF も） | arXiv の論文のうち、HTML に変換できたもの | arXiv の論文。2026 年 11 月末までのソースで、各論文の 1 つの版だけ |
| 変換する場所 | 利用者のブラウザの中 | arXiv のサーバー | ar5iv のサーバー |
| 数式 | PDF の字形から組み立てた TeX を KaTeX で描く。組み立てられない式は画像 | LaTeXML が TeX から作る MathML | LaTeXML が TeX から作る MathML |
| 目次 | あり | あり | なし |
| 引用にマウスを載せたとき | 参考文献の項目をカードで出す | 何も出ない | 何も出ない |

同じ節を 3 つで開き、2026-12-06 に撮った画面を並べる。
pdf2html の字が大きいのは、PDF を 150% で見たときの大きさにしているためである（[ADR-0014](docs/adr/0014-sizes-like-pdf-at-150-percent.md)）。

LLaMA の 1 節（本文と著者と年の引用）：

![LLaMA の 1 節を pdf2html、arXiv HTML、ar5iv で開いた画面](docs/media/compare-text.png)

DPO の 3 節（インライン数式と別行数式）：

![DPO の 3 節を pdf2html、arXiv HTML、ar5iv で開いた画面](docs/media/compare-math.png)

## ビルドと読み込み

前提として、rustup、Node 22.18 以上、npm が要る。
Rust の版は `rust-toolchain.toml` で固定しており、rustup が読む。
Homebrew の `rustc` が rustup の代理（`~/.cargo/bin`）より先に PATH で見つかるとビルドが止まるので、シェルの設定で PATH の先頭に `$HOME/.cargo/bin` を置く。

```sh
npm run setup    # 依存を入れる（wasm-pack はリポジトリの .tools/ に入る）
npm run build    # dist/ に拡張を作る
```

1. Chrome で chrome://extensions を開き、「デベロッパー モード」をオンにする。
2. 「パッケージ化されていない拡張機能を読み込む」で `dist/` を選ぶ。

## 使い方

1. 論文の PDF をタブで開く。
2. ツールバーの pdf2html のアイコンを押す。
   変換した HTML が新しいタブで開く。
3. 変換を終えると、GitHub Pages の表示用のページが変換した HTML のタブのすぐ右に自動で開き、変換した論文を通常の Web ページとして読める。
   ほかの拡張（翻訳の拡張など）はこのページで使える（[ADR-0008](docs/adr/0008-reader-page-on-github-pages.md)、[ADR-0009](docs/adr/0009-open-reader-automatically.md)）。
   表示用のページが論文を表示し終えると、変換した HTML のタブは自動で閉じる（[ADR-0010](docs/adr/0010-close-viewer-after-reader-shows.md)）。
   表示用のページを再読み込みすると論文は消えるので、元の PDF のタブでアイコンを押して変換し直す。
   表示用のページが論文を表示できずに変換した HTML のタブが残ったときは、そのタブの上部の「Web ページとして開く」を押して開き直す。

## プライバシー

変換はブラウザの中だけで行い、PDF とその内容をどこにも送らない（[ADR-0001](docs/adr/0001-convert-in-browser-only.md)）。
変換するたびに、GitHub Pages から表示用のページのファイルを自動で読み込むので、GitHub にはその要求（IP アドレスなど）が届く（[ADR-0009](docs/adr/0009-open-reader-automatically.md)）。
論文の中身はブラウザの中でそのタブに渡し、GitHub にも送らない。
渡した中身は、表示用のページのタブを閉じるか再読み込みするまで、そのタブのメモリーにだけ残る。

## 開発

作業の決まりとディレクトリの一覧は [AGENTS.md](AGENTS.md) にある。
