// Renders the launch kit from the HTML sources in this folder.
//   node brand/render.cjs            -> trailer mp4, x-banner.png, x-avatar.png, ../web/public/og.png
//   node brand/render.cjs --stills   -> images only (skip the video)
// Needs Playwright (Chromium) and ffmpeg on PATH. The trailer sets window.START when its
// timeline begins (after fonts load) and window.DONE when it ends; the recording is trimmed to that span.
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = __dirname;
const NAME = 'pvp';
const url = (f, q = '') => 'file://' + path.join(dir, f) + q;
const ffmpeg = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';

async function stills(b) {
  let p = await b.newPage({ viewport: { width: 1500, height: 500 } });
  await p.goto(url('banner.html'));
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(600);
  await p.screenshot({ path: path.join(dir, 'x-banner.png') });

  p = await b.newPage({ viewport: { width: 1200, height: 630 } });
  await p.goto(url('banner.html', '?og'));
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(600);
  await p.screenshot({ path: path.join(dir, '..', 'web', 'public', 'og.png') });

  p = await b.newPage({ viewport: { width: 400, height: 400 } });
  await p.goto(url('banner.html', '?avatar'));
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(300);
  await p.screenshot({ path: path.join(dir, 'x-avatar.png') });
}

async function trailer(b) {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), NAME + '-rec-'));
  const ctx = await b.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: tmp, size: { width: 1280, height: 720 } } });
  const p = await ctx.newPage();
  const t0 = Date.now();
  await p.goto(url('trailer.html'));
  await p.waitForFunction(() => window.DONE === true, null, { timeout: 90000 });
  const { start, total } = await p.evaluate(() => ({ start: window.START, total: window.TOTAL }));
  const v = p.video();
  await ctx.close();
  const webm = await v.path();
  const ss = Math.max(0, (start - t0) / 1000);
  const out = path.join(dir, `${NAME}-trailer.mp4`);
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', ss.toFixed(2), '-i', webm, '-t', (total / 1000).toFixed(2),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '25', '-movflags', '+faststart', '-an', out]);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${out} (trimmed ${ss.toFixed(2)}s lead-in, ${(total / 1000).toFixed(1)}s)`);
}

(async () => {
  const b = await chromium.launch();
  await stills(b);
  if (!process.argv.includes('--stills')) await trailer(b);
  await b.close();
})();
