// README の機能の録画（docs/media/*.gif）を作る（README「機能」）。
// 使い方：npm run build && npm run build:site の後に node scripts/record-demos.ts [場面の名前 ...]
//   場面を省くと、すべての GIF を撮り直す。compare は arXiv HTML、ar5iv と並べた画像を作る（arXiv に要求を出す）。
//   --probe は、各論文の reader の全体のスクリーンショットと HTML を一時ディレクトリに書く（場面を作るときに使う）。
// - 毎回、使い捨てのプロファイル（履歴、ログイン、ほかの拡張のない、シークレットウィンドウと同じ状態）の Chromium に dist/ だけを読み込む。
//   Google Chrome は --load-extension を受け付けないので、E2E と同じ Playwright の Chromium を使う（docs/dev/e2e.md「しくみ」）。
// - 録る論文は PAPERS の arXiv の論文で、README に出典とライセンスを書く。PDF は bench と同じく ensurePinnedPdf で ~/.cache/paper2html/papers/ に取得し、sha256 で確かめる。
//   PDF はローカルの HTTP サーバーから配り、reader は dist-site/ で応答する。ほかの名前の解決は失敗させ、外に要求を出さない（E2E と同じ）。
// - 前面のタブの画面を CDP の screencast で受け取って枚にする（Recorder。Playwright の録画を使わない理由もそこに書いた）。
// - 画面にはマウスのカーソルが映らないので、reader に飾りのカーソルを重ねる（ページの動きには関わらない）。
// - 枚を scripts/demo_media.py（uv が Pillow を入れて動かす）で GIF にする。uv が要る。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Locator, type Page } from '@playwright/test';
import { READER_URL } from '../extension/src/shared/reader-messages.ts';
import { readerFilePath, startPdfServer } from '../e2e/fixtures.ts';
import { which } from './tools.ts';
import { ensurePinnedPdf, type PinnedPdf } from '../bench/shared/pinned-pdf.ts';

const repoRoot = join(import.meta.dirname, '..');
const distDir = join(repoRoot, 'dist');
const mediaDir = join(repoRoot, 'docs', 'media');
const VIEWPORT = { width: 1280, height: 800 };
/** GIF の幅（px）と 1 秒の枚数。README で読める大きさと、ファイルの大きさの釣り合いで決めた。 */
const GIF_WIDTH = 960;
const GIF_FPS = 10;

/**
 * 録る論文。LLaMA と DPO は arXiv で CC BY 4.0（2026-12-06 に abs のページで確かめた）。
 * Attention は arXiv の非独占の配布許可で、利用者の指定で録画に使う（2026-12-06）。
 */
const PAPERS = {
  // 機能の録画の主な論文（1 段組み、数式、表、図、番号の引用）。bench/speed/papers.json と同じ版。
  attention: {
    fileName: '1706.03762v7.pdf',
    url: 'https://arxiv.org/pdf/1706.03762v7',
    sha256: 'bdfaa68d8984f0dc02beaca527b76f207d99b666d31d1da728ee0728182df697',
  },
  // 2 段組み、表、著者と年の引用。
  llama: {
    fileName: '2302.13971v1.pdf',
    url: 'https://arxiv.org/pdf/2302.13971v1',
    sha256: '2e663675ae36ad12adb2f5a05281bac2747ecf8d23d92bedd9f937a89fee7136',
  },
  // 別行数式の多い 1 段組み。
  dpo: {
    fileName: '2305.18290v3.pdf',
    url: 'https://arxiv.org/pdf/2305.18290v3',
    sha256: '92cb3a2b71362acda98a789b03d88688fd33cf5fcf13f81d2b1de30ee7d3b67a',
  },
} satisfies Record<string, PinnedPdf>;
type PaperId = keyof typeof PAPERS;

/** 飾りのカーソル。mousemove に付いて動く矢印で、pointer-events を持たない。 */
function fakeCursor(): void {
  if (location.protocol === 'chrome-extension:') return;
  const add = (): void => {
    const el = document.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText =
      'position:fixed;left:0;top:0;width:20px;height:20px;pointer-events:none;z-index:2147483647;transform:translate(-100px,-100px)';
    el.innerHTML =
      '<svg viewBox="0 0 20 20" width="20" height="20"><path d="M3 2l13 9-6 1-3 6z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    document.documentElement.append(el);
    // 参考文献のカードは top layer に出るので、z-index ではカーソルが下に隠れる。
    // カーソルも popover にし、ほかの popover が開くたびに出し直して、top layer のいちばん上に置く。
    el.setAttribute('popover', 'manual');
    el.style.margin = '0';
    el.style.border = '0';
    el.style.padding = '0';
    el.style.background = 'transparent';
    el.style.overflow = 'visible';
    el.showPopover();
    addEventListener(
      'toggle',
      (e) => {
        if (e.target === el || !(e instanceof ToggleEvent) || e.newState !== 'open') return;
        el.hidePopover();
        el.showPopover();
      },
      { capture: true },
    );
    addEventListener(
      'mousemove',
      (e) => {
        el.style.transform = `translate(${String(e.clientX - 3)}px,${String(e.clientY - 2)}px)`;
      },
      { capture: true, passive: true },
    );
  };
  if (document.documentElement === null) addEventListener('DOMContentLoaded', add);
  else add();
}

interface Frame {
  at: number;
  jpeg: Buffer;
}

/**
 * 前面のページの画面を、CDP の Page.startScreencast で受け取り続ける。枚は描き変わったときだけ届く。
 * Playwright の録画（recordVideo）はタブを作ったときに始まり、viewer のタブが閉じて前面になった reader のタブでは、
 * visibilityState が visible でも 1 秒ほどで枚が来なくなった（Playwright 1.65.2、2026-12-06）。前面にしてから始めると止まらない。
 */
class Recorder {
  readonly frames: Frame[] = [];
  private session: CDPSession | null = null;

  async start(page: Page): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    this.session = cdp;
    cdp.on('Page.screencastFrame', (event) => {
      this.frames.push({ at: Date.now(), jpeg: Buffer.from(event.data, 'base64') });
      cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 90,
      maxWidth: VIEWPORT.width,
      maxHeight: VIEWPORT.height,
    });
  }

  async stop(): Promise<void> {
    const cdp = this.session;
    this.session = null;
    if (cdp === null) return;
    await cdp.send('Page.stopScreencast').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}

interface Session {
  context: BrowserContext;
  /** ページごとに受け取った枚。 */
  recorders: Map<Page, Recorder>;
  /** ページを前面にして、枚を受け取り始める。 */
  record: (page: Page) => Promise<void>;
  pdfOrigin: string;
  close: () => Promise<void>;
}

async function openSession(paths: ReadonlyMap<string, string>): Promise<Session> {
  const { server, origin } = await startPdfServer(paths);
  // 第 1 引数の '' は、使い捨ての一時プロファイル。閉じると消える。
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${distDir}`,
      `--load-extension=${distDir}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    colorScheme: 'light',
    viewport: VIEWPORT,
  });
  const recorders = new Map<Page, Recorder>();
  await context.addInitScript(fakeCursor);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(READER_URL).origin });
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    // http(s) のほか（chrome-extension:、chrome:// の PDF ビューアなど）は止めない。止めると PDF ビューアが動かない。
    if (url.startsWith(origin) || !/^https?:/.test(url)) {
      await route.continue();
      return;
    }
    const file = url.startsWith(READER_URL) ? readerFilePath(url) : null;
    if (file === null) {
      await route.abort();
      return;
    }
    const type = file.endsWith('.html')
      ? 'text/html; charset=utf-8'
      : file.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : file.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : file.endsWith('.woff2')
            ? 'font/woff2'
            : 'application/octet-stream';
    await route.fulfill({ status: 200, contentType: type, body: readFileSync(file) });
  });
  return {
    context,
    recorders,
    record: async (page) => {
      await page.bringToFront();
      const r = new Recorder();
      recorders.set(page, r);
      await r.start(page);
    },
    pdfOrigin: origin,
    close: async () => {
      for (const r of recorders.values()) await r.stop();
      await context.close();
      server.close();
    },
  };
}

interface Converted {
  pdf: Page;
  viewer: Page;
  reader: Page;
  /** PDF を表示し終えた時刻、アイコンを押した時刻、viewer のタブが閉じた時刻。 */
  pdfShownAt: number;
  clickedAt: number;
  viewerClosedAt: number;
}

/**
 * PDF のタブを開き、アイコンを押したときの service worker と同じく、openerTabId と押した時刻を付けて viewer を開く。
 * reader が表示し終えて viewer のタブが閉じるまで待つ。
 * @param hash PDF の URL に付ける断片（#page=2 など）。PDF ビューアの最初に出すページを決める。
 */
async function convert(s: Session, name: string, pdfWait = 1500, hash = ''): Promise<Converted> {
  const before = new Set(s.context.pages());
  const pdf = await s.context.newPage();
  const pdfUrl = `${s.pdfOrigin}/${name}`;
  await pdf.goto(pdfUrl + hash);
  await s.record(pdf);
  // PDF ビューアが描き終えるまで待つ（描き終えの知らせを取れないので、時間で待つ）。
  await pdf.waitForTimeout(1500);
  const pdfShownAt = Date.now();
  await pdf.waitForTimeout(pdfWait);
  const sw = s.context.serviceWorkers()[0] ?? (await s.context.waitForEvent('serviceworker'));
  const viewerPromise = s.context.waitForEvent('page', (p) => p.url().startsWith('chrome-extension://'));
  // 途中で失敗したときに、待っている約束が未処理の拒否にならないようにする。
  viewerPromise.catch(() => undefined);
  const clickedAt = Date.now();
  await sw.evaluate(async (src) => {
    // tabs の権限がないので URL では探せない。アイコンを押すのと同じく、前面のタブを使う。
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined) throw new Error('PDF のタブが見つからない');
    const u = new URL(chrome.runtime.getURL('viewer.html'));
    u.searchParams.set('src', src);
    u.searchParams.set('clicked', String(Date.now()));
    await chrome.tabs.create({ url: u.href, openerTabId: tab.id, index: tab.index + 1 });
  }, pdfUrl);
  const viewer = await viewerPromise;
  await s.recorders.get(pdf)?.stop();
  await s.record(viewer);
  viewer.on('console', (m) => {
    if (m.type() === 'error') console.error(`viewer: ${m.text()}`);
  });
  const viewerClosed = viewer.waitForEvent('close', { timeout: 60_000 }).then(() => Date.now());
  viewerClosed.catch(() => undefined);
  // page の知らせの時点では URL がまだ about:blank のことがあるので、開いているページの URL を見て待つ。
  let reader: Page | undefined;
  for (let waited = 0; reader === undefined; waited += 100) {
    if (waited > 60_000) throw new Error(`reader が開かない（${s.context.pages().map((p) => p.url()).join(', ')}）`);
    await new Promise((r) => setTimeout(r, 100));
    reader = s.context.pages().find((p) => !before.has(p) && p.url().startsWith(READER_URL));
  }
  // 拡張が開いたタブは、context.route が付く前に最初の要求を出すことがあり、そのときは名前の解決に失敗して
  // Chrome のエラーのページになる（docs/dev/e2e.md「reader」）。route が付いた後に読み直す。鍵の期限（KEY_TTL_MS、60 秒）の内に読み直すので、鍵は使える。
  await reader.waitForLoadState('domcontentloaded');
  if ((await reader.evaluate(() => location.href)).startsWith('chrome-error:')) await reader.reload();
  await reader.getByTestId('reader-article').waitFor({ state: 'visible', timeout: 60_000 });
  const viewerClosedAt = await viewerClosed;
  await s.record(reader);
  return { pdf, viewer, reader, pdfShownAt, clickedAt, viewerClosedAt };
}

/** 飾りのカーソルの今の位置（page.mouse は位置を返さないので、ここで覚える）。 */
const cursorAt = new WeakMap<Page, { x: number; y: number }>();

/** マウスを、点まで ms ミリ秒かけてなめらかに動かす（録った枚でカーソルの動きを追えるようにする）。 */
async function glide(page: Page, to: { x: number; y: number }, ms = 700): Promise<void> {
  const from = cursorAt.get(page) ?? { x: VIEWPORT.width - 40, y: VIEWPORT.height - 40 };
  const steps = Math.max(1, Math.round(ms / 30));
  for (let i = 1; i <= steps; i += 1) {
    // ease-in-out で動かす。
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.mouse.move(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e);
    await page.waitForTimeout(ms / steps);
  }
  cursorAt.set(page, to);
}

async function centerOf(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${locator.toString()} が見えない`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** 要素を、画面の上から高さの ratio の位置まで、なめらかにスクロールする。 */
async function scrollToEl(locator: Locator, ratio = 0.25, wait = 1200): Promise<void> {
  await locator.evaluate((el, r) => {
    const top = el.getBoundingClientRect().top + scrollY - innerHeight * r;
    scrollTo({ top, behavior: 'smooth' });
  }, ratio);
  await locator.page().waitForTimeout(wait);
}

/** reader をすぐに要素の位置へ移す（録る前の準備。なめらかにしない）。 */
async function jumpToEl(locator: Locator, ratio = 0.25): Promise<void> {
  await locator.evaluate((el, r) => {
    scrollTo({ top: el.getBoundingClientRect().top + scrollY - innerHeight * r, behavior: 'instant' });
  }, ratio);
  await locator.page().waitForTimeout(800);
}

interface Segment {
  page: Page;
  from: number;
  to: number;
}

/** 場面。録る操作を行い、GIF にする動画の区間（ページと時刻）を返す。 */
type Scene = (s: Session) => Promise<Segment[]>;

/** reader で操作を録る場面。変換を終えてから準備（prepare）をし、その後の操作（act）だけを区間にする。 */
function readerScene(
  paper: PaperId,
  prepare: (reader: Page) => Promise<void>,
  act: (reader: Page) => Promise<void>,
): Scene {
  return async (s) => {
    const { reader } = await convert(s, PAPERS[paper].fileName, 0);
    await reader.mouse.move(VIEWPORT.width - 40, VIEWPORT.height - 40);
    cursorAt.set(reader, { x: VIEWPORT.width - 40, y: VIEWPORT.height - 40 });
    await prepare(reader);
    const from = Date.now();
    await act(reader);
    return [{ page: reader, from, to: Date.now() }];
  };
}

const SCENES: Record<string, Scene> = {
  // PDF のタブ → アイコンを押す → viewer の進捗 → reader。
  'one-click': async (s) => {
    const c = await convert(s, PAPERS.attention.fileName, 1500);
    const shownAt = Date.now();
    await c.reader.waitForTimeout(1200);
    await c.reader.mouse.wheel(0, 500);
    await c.reader.waitForTimeout(1500);
    return [
      { page: c.pdf, from: c.pdfShownAt, to: c.clickedAt },
      { page: c.viewer, from: c.clickedAt, to: c.viewerClosedAt },
      { page: c.reader, from: c.viewerClosedAt, to: shownAt + 2700 },
    ];
  },
  // 2 段組みの PDF のページ → 同じ節を 1 段に並べ直した reader。Attention は 1 段組みなので、LLaMA で録る。
  layout: async (s) => {
    const c = await convert(s, PAPERS.llama.fileName, 2500, '#page=2');
    const heading = c.reader.getByRole('heading', { name: '2 Approach' });
    await jumpToEl(heading, 0.08);
    const from = Date.now();
    await c.reader.waitForTimeout(1500);
    await c.reader.mouse.wheel(0, 300);
    await c.reader.waitForTimeout(800);
    await c.reader.mouse.wheel(0, 300);
    await c.reader.waitForTimeout(1500);
    return [
      { page: c.pdf, from: c.pdfShownAt, to: c.pdfShownAt + 2500 },
      { page: c.reader, from, to: Date.now() },
    ];
  },
  // 目次の項目を押すと、その節へ移る。
  toc: readerScene(
    'attention',
    async () => undefined,
    async (r) => {
      const toc = r.getByTestId('reader-toc');
      await r.waitForTimeout(600);
      for (const name of ['3.5 Positional Encoding', '6 Results']) {
        const link = toc.getByRole('link', { name, exact: true });
        await glide(r, await centerOf(link));
        await r.waitForTimeout(400);
        await link.click();
        await r.waitForTimeout(1800);
      }
    },
  ),
  // 別行数式の「TeX をコピー」。Scaled Dot-Product Attention の式 1 で録る。
  math: readerScene(
    'attention',
    async (r) => {
      await jumpToEl(r.locator('#eq-1'), 0.45);
    },
    async (r) => {
      const eq = r.locator('#eq-1');
      await r.waitForTimeout(600);
      const box = await eq.boundingBox();
      if (box !== null) await glide(r, { x: box.x + box.width * 0.45, y: box.y + box.height / 2 });
      await r.waitForTimeout(700);
      const button = eq.locator('button.copy-tex');
      await glide(r, await centerOf(button), 500);
      await r.waitForTimeout(400);
      await button.click();
      // 「コピーしました」は COPY_FEEDBACK_MS（1.5 秒）で元に戻るので、その前に録画を終え、コピーした後の画面で止める。
      await r.waitForTimeout(1200);
    },
  ),
  // 図と表。
  figures: readerScene(
    'attention',
    async (r) => {
      await jumpToEl(r.locator('#fig-1'), 0.06);
    },
    async (r) => {
      await r.waitForTimeout(1800);
      await scrollToEl(r.locator('#tab-2'), 0.08, 1500);
      await r.waitForTimeout(1500);
    },
  ),
  // 引用にマウスを載せると参考文献のカード。カードから Google Scholar で検索でき、引用をコピーできる。
  references: readerScene(
    'attention',
    async (r) => {
      await jumpToEl(r.locator('a[href^="#bib-"]').first(), 0.3);
    },
    async (r) => {
      await r.waitForTimeout(500);
      const cite = r.locator('a[href="#bib-13"]').first();
      await glide(r, await centerOf(cite));
      await r.waitForTimeout(1500);
      const card = r.getByTestId('reader-reference-card');
      await card.waitFor({ state: 'visible' });
      await glide(r, await centerOf(r.getByTestId('reader-reference-card-search')), 600);
      await r.waitForTimeout(1000);
      const other = r.locator('a[href="#bib-35"]').first();
      await glide(r, await centerOf(other), 800);
      await r.waitForTimeout(1500);
      const copy = r.getByTestId('reader-reference-card-copy');
      await glide(r, await centerOf(copy), 600);
      await r.waitForTimeout(400);
      await copy.click();
      // 「コピーしました」は COPY_FEEDBACK_MS（1.5 秒）で元に戻るので、その前に録画を終え、コピーした後の画面で止める。
      await r.waitForTimeout(1200);
    },
  ),
};

/** arXiv HTML、ar5iv と並べる節。arXiv の 2 つの HTML は、取得した日の版を撮る（2026-12-06 に撮った）。 */
const COMPARISONS: readonly { name: string; paper: PaperId; heading: RegExp; arxiv: string; ar5iv: string }[] = [
  {
    name: 'compare-text',
    paper: 'llama',
    heading: /^\s*1\s+Introduction\s*$/,
    arxiv: 'https://arxiv.org/html/2302.13971v1',
    ar5iv: 'https://ar5iv.labs.arxiv.org/html/2302.13971',
  },
  {
    name: 'compare-math',
    paper: 'dpo',
    heading: /^\s*3\s+Preliminaries\s*$/,
    arxiv: 'https://arxiv.org/html/2305.18290v3',
    ar5iv: 'https://ar5iv.labs.arxiv.org/html/2305.18290',
  },
];
/** 比べる画像の 1 枚の大きさ（px）。本文の列の幅に合わせた。 */
const CLIP = { width: 860, height: 640 };
/** 見出しを置く、画面の上からの位置（px）。arXiv HTML の上部のバー（60 px）の下に出す。 */
const HEADING_TOP = 96;

/** 見出しを画面の上に置き、見出しの左端から CLIP の大きさを撮る。 */
async function shotSection(page: Page, heading: RegExp, out: string): Promise<void> {
  const h = page.getByRole('heading', { name: heading }).first();
  await h.evaluate((el, top) => {
    scrollTo({ top: el.getBoundingClientRect().top + scrollY - top, behavior: 'instant' });
  }, HEADING_TOP);
  await page.waitForTimeout(1500);
  const box = await h.boundingBox();
  if (box === null) throw new Error(`見出しが見えない：${String(heading)}`);
  const x = Math.max(0, Math.round(box.x - 24));
  const y = HEADING_TOP - 24;
  await page.screenshot({
    path: out,
    clip: { x, y, width: Math.min(CLIP.width, VIEWPORT.width - x), height: CLIP.height },
  });
}

/** pdf2html の reader、arXiv HTML、ar5iv の同じ節を撮り、横に並べる。 */
async function compare(served: ReadonlyMap<string, string>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pdf2html-compare-'));
  // arXiv の 2 つの HTML は、拡張を入れない別の使い捨てのブラウザで開く（こちらは外に出る）。
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const web = await browser.newContext({ viewport: VIEWPORT, locale: 'ja-JP', colorScheme: 'light' });
    for (const c of COMPARISONS) {
      const s = await openSession(served);
      try {
        const { reader } = await convert(s, PAPERS[c.paper].fileName, 0);
        await shotSection(reader, c.heading, join(dir, 'pdf2html.png'));
      } finally {
        await s.close();
      }
      for (const site of ['arxiv', 'ar5iv'] as const) {
        const page = await web.newPage();
        await page.goto(c[site], { waitUntil: 'networkidle', timeout: 60_000 });
        await shotSection(page, c.heading, join(dir, `${site}.png`));
        await page.close();
      }
      const out = join(mediaDir, `${c.name}.png`);
      media(['stitch', out, 'pdf2html', join(dir, 'pdf2html.png'), 'arXiv HTML', join(dir, 'arxiv.png'), 'ar5iv', join(dir, 'ar5iv.png')]);
      console.log(`${c.name}: ${out}`);
    }
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function probe(s: Session): Promise<void> {
  for (const id of Object.keys(PAPERS) as PaperId[]) {
    const { reader } = await convert(s, PAPERS[id].fileName, 300);
    const out = join(tmpdir(), `pdf2html-probe-${id}.png`);
    await reader.screenshot({ path: out, fullPage: true });
    const html = await reader.getByTestId('reader-article').innerHTML();
    writeFileSync(join(tmpdir(), `pdf2html-probe-${id}.html`), html);
    console.log(`probe: ${out}`);
  }
}

/** 区間の枚を書き出し、scripts/demo_media.py で GIF にする。各枚の長さは、次の枚までの時間にする。 */
function toGif(s: Session, segments: Segment[], out: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'pdf2html-demo-'));
  try {
    const frames: { path: string; ms: number }[] = [];
    for (const seg of segments) {
      const recorded = s.recorders.get(seg.page)?.frames ?? [];
      // 区間の始まりの時点の画面（その前に届いた最後の枚）から始め、1 秒に GIF_FPS 枚より細かい枚は間引く。
      // 間引く枚は捨てずに、直前に残した枚の画面を置き換える。CDP は画面が変わったときだけ枚を送るので、
      // 捨てると、その後に変わらない画面（コピーした後のボタン、スクロールの止まった位置）が GIF に残らないため。
      const before = recorded.filter((f) => f.at < seg.from).at(-1);
      const inRange: Frame[] = before === undefined ? [] : [{ at: seg.from, jpeg: before.jpeg }];
      for (const f of recorded) {
        if (f.at < seg.from || f.at >= seg.to) continue;
        const last = inRange.at(-1);
        if (last !== undefined && f.at - last.at < 1000 / GIF_FPS) {
          inRange[inRange.length - 1] = { at: last.at, jpeg: f.jpeg };
          continue;
        }
        inRange.push(f);
      }
      if (inRange.length === 0) throw new Error(`区間に枚がありません（${seg.page.url()}）`);
      inRange.forEach((f, i) => {
        const path = join(dir, `${String(frames.length).padStart(5, '0')}.jpg`);
        writeFileSync(path, f.jpeg);
        const next = inRange[i + 1]?.at ?? seg.to;
        frames.push({ path, ms: next - f.at });
      });
    }
    const spec = join(dir, 'frames.json');
    writeFileSync(spec, JSON.stringify({ width: GIF_WIDTH, frames }));
    media(['gif', spec, out]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function media(args: string[]): void {
  // 作業フォルダに置かれた同じ名前の実行ファイルを呼ばないよう、PATH の絶対パスのディレクトリから探す（docs/dev/security.md）。
  const uv = which('uv');
  if (uv === null) throw new Error('uv が見つかりません。uv を入れてください。');
  const r = spawnSync(uv, ['run', '--quiet', '--python', '3.12', join(import.meta.dirname, 'demo_media.py'), ...args], {
    stdio: 'inherit',
  });
  if (r.status !== 0) throw new Error('scripts/demo_media.py が失敗しました');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!existsSync(join(distDir, 'manifest.json')) || !existsSync(join(repoRoot, 'dist-site', 'reader', 'index.html'))) {
    throw new Error('dist/ と dist-site/ がありません。npm run build と npm run build:site を先に流してください。');
  }
  const papers = {} as Record<PaperId, string>;
  const served = new Map<string, string>();
  for (const id of Object.keys(PAPERS) as PaperId[]) {
    papers[id] = await ensurePinnedPdf(PAPERS[id]);
    served.set(PAPERS[id].fileName, papers[id]);
  }
  if (argv.includes('--probe')) {
    const s = await openSession(served);
    try {
      await probe(s);
    } finally {
      await s.close();
    }
    return;
  }
  mkdirSync(mediaDir, { recursive: true });
  if (argv.includes('compare')) {
    await compare(served);
    return;
  }
  const names = argv.length > 0 ? argv : Object.keys(SCENES);
  for (const name of names) {
    const scene = SCENES[name];
    if (scene === undefined) throw new Error(`場面がありません：${name}（${Object.keys(SCENES).join('、')}）`);
    const s = await openSession(served);
    let segments: Segment[];
    try {
      segments = await scene(s);
    } finally {
      await s.close();
    }
    const out = join(mediaDir, `${name}.gif`);
    toGif(s, segments, out);
    console.log(`${name}: ${out}`);
  }
}

await main();
