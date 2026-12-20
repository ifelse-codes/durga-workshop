// Films the same steps the proof used, on the old version and then the new one. A film is for people to look at:
// it is never the proof, and a missing film is reported as missing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, unpack } from './verify.mjs';

const SIZE = { width: 1280, height: 720 };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const card = () => `<!doctype html><meta charset="utf-8"><style>body{margin:0;height:100vh;display:grid;place-content:center;text-align:center;background:#241a33;color:#fff;font:26px system-ui,sans-serif}h1{font-size:64px;margin:0 0 12px}</style><h1></h1><p></p>`;

async function act(page, base, s) {
  const at = () => page.locator(s.selector);
  switch (s.action) {
    case 'goto': return page.goto(base + s.path, { waitUntil: 'networkidle' });
    case 'click': return at().click();
    case 'dblclick': return at().dblclick();
    case 'hover': return at().hover();
    case 'fill': return at().fill(s.value);
    case 'type': return at().pressSequentially(s.text, { delay: 60 });
    case 'press': return at().press(s.key);
    case 'selectOption': return at().selectOption(s.label !== undefined ? { label: s.label } : s.value);
    case 'waitFor': return s.count === undefined ? at().waitFor({ state: s.state ?? 'visible' }) : page.waitForFunction(([q, n]) => document.querySelectorAll(q).length === n, [s.selector, s.count]);
    default: throw new Error(`The film cannot show "${s.action}".`);
  }
}

/** Returns { path, oldStoppedAt }. oldStoppedAt is the step where the old version could not go on, or null. */
export async function film({ repo, spec, scenario, pramanHome, out }) {
  const { chromium } = createRequire(join(pramanHome, 'package.json'))('playwright');
  const work = mkdtempSync(join(tmpdir(), 'durga-film-')), open = [];
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    let oldStoppedAt = null; const clips = [];
    for (const [title, commit] of [['Before', spec.beforeCommit], ['After', spec.commit]]) {
      const site = await serve(unpack(repo, commit, join(work, title))); open.push(site);
      const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: work, size: SIZE }, serviceWorkers: 'block' });
      context.setDefaultTimeout(5000);
      await context.route((u) => u.origin !== site.url, (r) => r.abort());
      const page = await context.newPage();
      await page.setContent(card());
      await page.evaluate(([t, l]) => { document.querySelector('h1').textContent = t; document.querySelector('p').textContent = l; }, [title, `Version ${commit.slice(0, 7)}`]);
      await pause(1200);
      for (const [i, step] of scenario.steps.entries()) {
        try { await act(page, site.url, step); } catch (e) {
          if (title === 'After') throw e;
          oldStoppedAt = i; break;
        }
        await pause(700);
      }
      const shown = scenario.checks.find((c) => c.id === scenario.regressionCheck)?.selector;
      const target = shown ? page.locator(shown) : null;
      if (target && (await target.count()) === 1) {
        await target.scrollIntoViewIfNeeded();
        await target.evaluate((el) => { el.style.outline = '4px solid #c8321f'; el.style.outlineOffset = '6px'; });
      }
      await pause(1800);
      const video = page.video();
      await context.close();
      clips.push(await video.path());
    }
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', clips[0], '-i', clips[1], '-filter_complex', '[0:v]fps=25,format=yuv420p[a];[1:v]fps=25,format=yuv420p[b];[a][b]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-crf', '24', '-movflags', '+faststart', out]);
    return { path: out, oldStoppedAt };
  } finally {
    await browser?.close();
    await Promise.all(open.map((s) => s.close()));
    rmSync(work, { recursive: true, force: true });
  }
}
