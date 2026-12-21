// Uses the real Praman and real git. Needs PRAMAN_HOME.
import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { callbackKey, readCallback, readFilmCallback } from '../worker/src/jobs.ts';
import { clone, collect, report, uploadFilm, verify } from './verify.mjs';

const pramanHome = process.env.PRAMAN_HOME;
assert.ok(pramanHome, 'Set PRAMAN_HOME. This test never skips itself.');
const made = []; after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const page = (text) => `<!doctype html><title>t</title><p id="m">${text}</p>`;
const scenario = (o = {}) => JSON.stringify({ title: 't', change: 'code is accepted', regressionCheck: 'c1', steps: [{ action: 'goto', path: '/index.html', note: 'open' }],
  checks: [{ id: 'c1', kind: 'text', selector: '#m', equals: 'accepted' }], requirements: [{ id: 'R1', text: 'code is accepted', checks: ['c1'] }], ...o });

function repo(fixed, test = scenario()) {
  const dir = mkdtempSync(join(tmpdir(), 'durga-repo-')); made.push(dir);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const put = (p, c) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); };
  const save = (m) => { git('add', '-A'); git('commit', '-qm', m, '--allow-empty'); return git('rev-parse', 'HEAD'); };
  git('init', '-q'); put('shop/index.html', page('refused')); const beforeCommit = save('old');
  put('proof/r1/scenario.json', test); put('shop/index.html', page(fixed)); const commit = save('new');
  return { dir, put, save, spec: { commit, beforeCommit, scenarioPath: 'proof/r1/scenario.json', testsSha: createHash('sha256').update(test).digest('hex') } };
}
const run = (r, spec = r.spec) => verify({ repo: r.dir, spec, pramanHome });

describe('verify', { concurrency: 2 }, () => {
  test('a real fix passes, and the old version is seen to fail', async () => {
    const r = repo('accepted'), v = await run(r);
    assert.equal(v.verdict, 'passed', v.reason); assert.equal(v.failedBefore, true); assert.equal(v.commit, r.spec.commit);
    assert.deepEqual(v.checks.map((c) => [c.id, c.requirementIds, c.verdict]), [['c1', ['R1'], 'passed']]);
  });
  test('no fix fails', async () => { const v = await run(repo('refused')); assert.equal(v.verdict, 'failed'); assert.equal(v.checks[0].verdict, 'failed'); });
  test('a missing element is not proven', async () => {
    const v = await run(repo('accepted', scenario({ checks: [{ id: 'c1', kind: 'text', selector: '#gone', equals: 'accepted' }] }))); assert.equal(v.verdict, 'not_proven');
  });
  test('a check that already passed on the old version is never a pass', async () => {
    const v = await run(repo('accepted', scenario({ checks: [{ id: 'c1', kind: 'visible', selector: '#m', equals: true }] }))); assert.notEqual(v.verdict, 'passed');
  });
  test('a requirement without a check is not proven', async () => {
    const v = await run(repo('accepted', scenario({ requirements: [{ id: 'R1', text: 'a', checks: ['c1'] }, { id: 'R2', text: 'b', checks: [] }] }))); assert.equal(v.verdict, 'not_proven');
  });
  test('edited tests are not proven', async () => {
    const r = repo('refused'); r.put('proof/r1/scenario.json', scenario({ checks: [{ id: 'c1', kind: 'text', selector: '#m', equals: 'refused' }] }));
    const v = await run(r, { ...r.spec, commit: r.save('cheat') }); assert.equal(v.verdict, 'not_proven'); assert.match(v.reason, /not the ones Quality wrote/);
  });
  test('uncommitted files are ignored', async () => { const r = repo('refused'); r.put('shop/index.html', page('accepted')); assert.equal((await run(r)).verdict, 'failed'); });
  test('wrong commit, bad path and bad hash are not proven', async () => {
    const r = repo('accepted');
    for (const o of [{ commit: r.spec.beforeCommit }, { scenarioPath: '../x' }, { scenarioPath: 'shop/index.html' }, { commit: 'main' }, { beforeCommit: '--help' }]) assert.equal((await run(r, { ...r.spec, ...o })).verdict, 'not_proven');
  });
  test('films go into the result, and a film or upload failure never changes the proof', async () => {
    const r = repo('accepted'), uploads = [];
    const fakeFilm = async ({ out }) => { writeFileSync(out.before, 'before film'); writeFileSync(out.after, 'after film'); return { ...out, oldStoppedAt: null }; };
    const sent = await verify({ repo: r.dir, spec: r.spec, pramanHome, film: fakeFilm,
      uploadFilm: async (o) => { uploads.push([o.which, readFileSync(o.path, 'utf8')]); return `https://loom.example/${o.which}?token=PRIVATE-TOKEN`; } });
    assert.equal(sent.verdict, 'passed'); assert.equal(sent.failedBefore, true); assert.deepEqual(uploads, [['before', 'before film'], ['after', 'after film']]);
    assert.equal(sent.beforeVideoUrl, 'https://loom.example/before?token=PRIVATE-TOKEN'); assert.equal(sent.afterVideoUrl, 'https://loom.example/after?token=PRIVATE-TOKEN');

    const secret = `https://user:${'k'.repeat(32)}@example.test/private`;
    const logs = [], log = console.log, err = console.error, warn = console.warn;
    console.log = console.error = console.warn = (...a) => logs.push(a.join(' '));
    try {
      const failedFilm = await verify({ repo: r.dir, spec: r.spec, pramanHome, film: async () => { throw new Error(secret); }, uploadFilm: async () => { throw new Error(secret); } });
      assert.equal(failedFilm.verdict, 'passed'); assert.equal(failedFilm.beforeVideoUrl, null); assert.equal(failedFilm.afterVideoUrl, null);
      const failedSend = await verify({ repo: r.dir, spec: r.spec, pramanHome, film: fakeFilm, uploadFilm: async () => { throw new Error(secret); } });
      assert.equal(failedSend.verdict, 'passed'); assert.equal(failedSend.beforeVideoUrl, null); assert.equal(failedSend.afterVideoUrl, null);
      assert.ok(!logs.join('\n').includes(secret), 'no key or private URL is printed');
      assert.ok(!logs.join('\n').includes('PRIVATE-TOKEN'), 'no token URL is printed');
    } finally { console.log = log; console.error = err; console.warn = warn; }
  });
});

describe('report', () => {
  const master = 'm'.repeat(40), job = { installationId: 'i', runId: 'r', attempt: 1, kind: 'verify', expiresAt: Date.now() + 3_600_000, nonce: 'n' };
  const door = async (reply) => { const got = []; const s = createServer(async (q, r) => { let raw = ''; for await (const c of q) raw += c; got.push([raw, q.headers['x-durga-signature']]); const [status, body] = reply(got.length); r.writeHead(status); r.end(body); });
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); return { got, url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((ok) => { s.close(ok); s.closeAllConnections(); }) }; };
  test('the Worker accepts the signature, and a server error is retried', async () => {
    const d = await door((n) => (n === 1 ? [503, ''] : [200, '{"state":"accepted"}']));
    try {
      assert.equal(await report({ url: d.url, key: await callbackKey(master, job), job, result: { verdict: 'passed' } }), 'accepted');
      assert.equal(d.got.length, 2); assert.deepEqual((await readCallback(master, ...d.got[1], Date.now())).result, { verdict: 'passed' });
    } finally { await d.close(); }
  });
  test('a refusal is loud and is not retried', async () => {
    const d = await door(() => [401, '']);
    try { await assert.rejects(report({ url: d.url, key: 'k'.repeat(40), job, result: 1 }), /401/); assert.equal(d.got.length, 1); } finally { await d.close(); }
  });
  test('a film is sent raw with a signature over job, side, length and hash, and secrets are never printed', async () => {
    const master = 'm'.repeat(40), k = { installationId: 'i', runId: 'r', attempt: 2, kind: 'verify', expiresAt: Date.now() + 60_000, nonce: 'job/nonce' };
    const key = await callbackKey(master, k), bytes = Buffer.from('film bytes'), dir = mkdtempSync(join(tmpdir(), 'durga-upload-')); made.push(dir);
    const file = join(dir, 'film.mp4'); writeFileSync(file, bytes);
    const seen = [], s = createServer(async (q, r) => {
      const chunks = []; for await (const c of q) chunks.push(c);
      const body = Buffer.concat(chunks), which = new URL(q.url, 'http://x').searchParams.get('which');
      const ok = await readFilmCallback(master, q.headers['x-durga-job'] ?? '', which, body.length, createHash('sha256').update(body).digest('hex'), q.headers['x-durga-signature'] ?? '', Date.now());
      seen.push({ which, type: q.headers['content-type'], body, ok: !!ok });
      r.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ url: ok ? 'https://loom.example/play?token=SECRET-TOKEN' : null }));
    });
    await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); const url = `http://127.0.0.1:${s.address().port}`;
    const logs = [], log = console.log, err = console.error, warn = console.warn;
    console.log = console.error = console.warn = (...a) => logs.push(a.join(' '));
    try {
      assert.equal(await uploadFilm({ url, key, job: k, which: 'before', path: file, type: 'video/mp4' }), 'https://loom.example/play?token=SECRET-TOKEN');
      assert.deepEqual(seen.map((x) => [x.which, x.type, x.ok, x.body.toString()]), [['before', 'video/mp4', true, 'film bytes']]);
      const bad = createServer((q, r) => { q.resume(); r.writeHead(500); r.end(`failed for ${key} ${url}/jobs/film?token=SECRET-TOKEN`); });
      await new Promise((ok) => bad.listen(0, '127.0.0.1', ok));
      try {
        await assert.rejects(uploadFilm({ url: `http://127.0.0.1:${bad.address().port}`, key, job: k, which: 'after', path: file }), (e) => {
          assert.match(String(e), /500/); assert.ok(!String(e).includes(key)); assert.ok(!String(e).includes('SECRET-TOKEN')); return true;
        });
      } finally { await new Promise((ok) => bad.close(ok)); }
      assert.ok(!logs.join('\n').includes(key)); assert.ok(!logs.join('\n').includes('SECRET-TOKEN'));
    } finally { console.log = log; console.error = err; console.warn = warn; await new Promise((ok) => { s.close(ok); s.closeAllConnections(); }); }
  });
});

test('a job collects its details with the sign-in token, meant for this Worker only', async () => {
  const seen = [];
  const s = createServer(async (q, r) => { let raw = ''; for await (const c of q) raw += c; seen.push([q.url, q.headers.authorization, raw]); r.end(q.url.startsWith('/id') ? '{"value":"signed"}' : '{"job":1}'); });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); const url = `http://127.0.0.1:${s.address().port}`;
  try {
    assert.deepEqual(await collect({ url, jobId: 'j', idTokenUrl: `${url}/id?x=1`, idTokenKey: 'gh' }), { job: 1 });
    assert.equal(seen[0][0], `/id?x=1&audience=${encodeURIComponent(url)}`); assert.deepEqual(seen[1], ['/jobs/claim', 'Bearer signed', '{"job":"j"}']);
  } finally { await new Promise((ok) => { s.close(ok); s.closeAllConnections(); }); }
});
test('only our own Bitbucket workspace can be cloned', () => {
  for (const u of ['https://evil.example/x', 'https://bitbucket.org/other/x', 'https://bitbucket.org/idurga/../x', '--upload-pack=x', 'https://bitbucket.org/idurga/x?y']) assert.throws(() => clone(u, 'a'.repeat(40), '/nonexistent/x'), /not allowed/);
});

test('a Praman that overruns is stopped with the browsers it started, even when they hold its output open', async () => {
  const { praman } = await import('./verify.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'fake-praman-'));
  mkdirSync(join(home, 'dist'));
  // Like a browser: a grandchild that keeps stdout open and outlives its parent.
  writeFileSync(join(home, 'dist/cli.js'), "require('node:child_process').spawn('sleep', ['600'], { stdio: 'inherit' }); setTimeout(() => {}, 600000);");
  writeFileSync(join(home, 'package.json'), '{"type":"commonjs"}');
  const t0 = Date.now(), r = await praman(home, 'x.json', join(home, 'out'), 1500);
  assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
  assert.notEqual(r.code, 0);
});

describe('two requirements that both show the old fault', { concurrency: 2 }, () => {
  const two = (word) => `<!doctype html><title>t</title><p id="m">${word}</p><p id="n">${word}</p>`;
  function repo2(test) {
    const r = repo('accepted', test);
    // Rewrite both commits so the old shop shows the fault in both places and the new one fixes both.
    execFileSync('git', ['checkout', '-q', r.spec.beforeCommit], { cwd: r.dir });
    r.put('shop/index.html', two('refused')); const beforeCommit = r.save('old, two places');
    r.put('proof/r1/scenario.json', test); r.put('shop/index.html', two('accepted')); const commit = r.save('new, two places');
    return { ...r, spec: { ...r.spec, beforeCommit, commit } };
  }
  const checks = [{ id: 'c1', kind: 'text', selector: '#m', equals: 'accepted' }, { id: 'c2', kind: 'text', selector: '#n', equals: 'accepted' }];
  test('each requirement with its own failing check is proved on its own and passes', async () => {
    const v = await run(repo2(scenario({ checks, requirements: [{ id: 'R1', text: 'm', checks: ['c1'], regressionCheck: 'c1' }, { id: 'R2', text: 'n', checks: ['c2'], regressionCheck: 'c2' }] })));
    assert.equal(v.verdict, 'passed', v.reason); assert.equal(v.failedBefore, true); assert.deepEqual(v.checks.map((c) => c.verdict), ['passed', 'passed']);
  });
  test('without their own failing checks, a second old failure is still not proven', async () => {
    const v = await run(repo2(scenario({ checks, requirements: [{ id: 'R1', text: 'm', checks: ['c1'] }, { id: 'R2', text: 'n', checks: ['c2'] }] })));
    assert.equal(v.verdict, 'not_proven');
  });
  test('a requirement that names a failing check that passed on the old version is not proven', async () => {
    const r = repo2(scenario({ checks: [...checks, { id: 'c3', kind: 'text', selector: 'title', equals: 't' }], requirements: [{ id: 'R1', text: 'm', checks: ['c1'], regressionCheck: 'c1' }, { id: 'R2', text: 'n', checks: ['c2'], regressionCheck: 'c2' }, { id: 'R3', text: 't', checks: ['c3'], regressionCheck: 'c3' }] }));
    assert.equal((await run(r)).verdict, 'not_proven');
  });
});
