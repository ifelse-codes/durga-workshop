// Films the same steps the proof used, on the old version and then the new one. A film is for people to look at:
// it is never the proof, and a missing film is reported as missing.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, unpack } from './verify.mjs';

const SIZE = { width: 1280, height: 720 };
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_MS = 60_000;
export const FILM_LIMITS = { bytes: MAX_BYTES, ms: MAX_MS };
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

/** A film is only useful if it is small enough and short enough to watch. */
function checkFilm(path) {
  try {
    if (statSync(path).size > MAX_BYTES) throw new Error('The film is too large.');
    const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }).trim());
    if (!Number.isFinite(seconds) || seconds > MAX_MS / 1000) throw new Error('The film is too long.');
  } catch (e) {
    rmSync(path, { force: true });
    throw e;
  }
}

function encodeOne(input, out) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', input, '-vf', 'fps=25,format=yuv420p', '-c:v', 'libx264', '-crf', '24', '-movflags', '+faststart', out], { timeout: 90_000 });
  checkFilm(out);
}

function encodeBoth(first, second, out) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', first, '-i', second, '-filter_complex', '[0:v]fps=25,format=yuv420p[a];[1:v]fps=25,format=yuv420p[b];[a][b]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-crf', '24', '-movflags', '+faststart', out], { timeout: 90_000 });
  checkFilm(out);
}

/** Returns { path, oldStoppedAt } when `out` is a path, or { before, after, oldStoppedAt } when it has before and after. */
export async function film({ repo, spec, scenario, pramanHome, out }) {
  const { chromium } = createRequire(join(pramanHome, 'package.json'))('playwright');
  const work = mkdtempSync(join(tmpdir(), 'durga-film-')), open = [];
  let browser; const t0 = Date.now();
  // Stage names and seconds only: this log is public.
  const stage = (name) => console.log(`Film: ${name} at ${Math.round((Date.now() - t0) / 1000)} s.`);
  try {
    browser = await chromium.launch({ headless: true });
    stage('browser started');
    let oldStoppedAt = null; const clips = {};
    for (const [title, commit, which] of [['Before', spec.beforeCommit, 'before'], ['After', spec.commit, 'after']]) {
      const site = await serve(unpack(repo, commit, join(work, title))); open.push(site);
      const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: join(work, which), size: SIZE }, serviceWorkers: 'block' });
      context.setDefaultTimeout(5000);
      await context.route((u) => u.origin !== site.url, (r) => r.abort());
      const page = await context.newPage();
      stage(`${which}: page open`);
      const deadline = Date.now() + MAX_MS - 500;
      const wait = async (ms) => {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('The film is too long.');
        await pause(Math.min(ms, left));
        if (Date.now() >= deadline) throw new Error('The film is too long.');
      };
      await page.setContent(card());
      await page.evaluate(([t, l]) => { document.querySelector('h1').textContent = t; document.querySelector('p').textContent = l; }, [title, `Version ${commit.slice(0, 7)}`]);
      await wait(1200);
      for (const [i, step] of scenario.steps.entries()) {
        stage(`${which}: step ${i + 1} (${step.action})`);
        try { await act(page, site.url, step); } catch (e) {
          if (title === 'After') throw e;
          oldStoppedAt = i; break;
        }
        await wait(700);
      }
      const shown = scenario.checks.find((c) => c.id === scenario.regressionCheck)?.selector;
      const target = shown ? page.locator(shown) : null;
      if (target && (await target.count()) === 1) {
        await target.scrollIntoViewIfNeeded();
        await target.evaluate((el) => { el.style.outline = '4px solid #c8321f'; el.style.outlineOffset = '6px'; });
      }
      await wait(1800);
      const video = page.video();
      stage(`${which}: closing`);
      await context.close();
      clips[which] = await video.path();
      stage(`${which}: recorded`);
    }
    if (typeof out === 'string') {
      encodeBoth(clips.before, clips.after, out);
      return { path: out, oldStoppedAt };
    }
    if (out && typeof out.before === 'string' && typeof out.after === 'string') {
      encodeOne(clips.before, out.before);
      encodeOne(clips.after, out.after);
      return { before: out.before, after: out.after, oldStoppedAt };
    }
    throw new Error('No place to save the film.');
  } finally {
    await browser?.close();
    await Promise.all(open.map((s) => s.close()));
    rmSync(work, { recursive: true, force: true });
  }
}
