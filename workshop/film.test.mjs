// Uses real git, Chromium and ffmpeg. Needs PRAMAN_HOME.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { film } from './film.mjs';

const pramanHome = process.env.PRAMAN_HOME; assert.ok(pramanHome, 'Set PRAMAN_HOME.');
const dir = mkdtempSync(join(tmpdir(), 'durga-film-test-')); after(() => rmSync(dir, { recursive: true, force: true }));
const repo = join(dir, 'repo'); mkdirSync(join(repo, 'shop'), { recursive: true });
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }).trim();
const save = (word, extra = '') => { writeFileSync(join(repo, 'shop/index.html'), `<!doctype html><title>t</title><body style="background:#fff"><h1 id="m">${word}</h1>${extra}`); git('add', '-A'); git('commit', '-qm', word); return git('rev-parse', 'HEAD'); };
git('init', '-q');
const spec = { beforeCommit: save('refused'), commit: save('accepted', '<button id="b">Go</button>') };
const scenario = { regressionCheck: 'c1', checks: [{ id: 'c1', selector: '#m' }], steps: [{ action: 'goto', path: '/index.html' }] };
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', f], { encoding: 'utf8' }));

test('one playable video shows before, then after', async () => {
  const out = process.env.KEEP_FILM || join(dir, 'a.mp4');
  assert.equal((await film({ repo, spec, scenario, pramanHome, out })).oldStoppedAt, null);
  const p = probe(out); assert.deepEqual([p.streams.length, p.streams[0].codec_name, p.streams[0].width, p.streams[0].height], [1, 'h264', 1280, 720]);
  assert.ok(Number(p.format.duration) > 6, p.format.duration);
});
test('it can save the before and after films separately', async () => {
  const before = join(dir, 'before.mp4'), after = join(dir, 'after.mp4');
  const got = await film({ repo, spec, scenario, pramanHome, out: { before, after } });
  assert.equal(got.oldStoppedAt, null); assert.equal(got.before, before); assert.equal(got.after, after);
  for (const f of [before, after]) {
    const p = probe(f); assert.deepEqual([p.streams.length, p.streams[0].codec_name, p.streams[0].width, p.streams[0].height], [1, 'h264', 1280, 720]);
    assert.ok(Number(p.format.duration) > 1, p.format.duration);
  }
});
test('it says where the old version got stuck, and never hides a stuck new version', async () => {
  const steps = [...scenario.steps, { action: 'click', selector: '#b' }], out = join(dir, 'b.mp4');
  assert.equal((await film({ repo, spec, scenario: { ...scenario, steps }, pramanHome, out })).oldStoppedAt, 1);
  const bad = join(dir, 'c.mp4');
  await assert.rejects(film({ repo, spec, scenario: { ...scenario, steps: [...scenario.steps, { action: 'click', selector: '#none' }] }, pramanHome, out: bad }));
  assert.equal(existsSync(bad), false);
});

test('the film never imports the verify job, which waits at its top level while it runs', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('./film.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /from ['"]\.\/verify\.mjs['"]|import\(['"]\.\/verify\.mjs['"]\)/);
});
