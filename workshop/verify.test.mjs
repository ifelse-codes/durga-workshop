// Uses the real Praman and real git. Needs PRAMAN_HOME.
import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { callbackKey, readCallback } from '../worker/src/jobs.ts';
import { clone, collect, report, verify } from './verify.mjs';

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
});

describe('report', () => {
  const master = 'm'.repeat(40), job = { installationId: 'i', runId: 'r', attempt: 1, kind: 'verify', expiresAt: Date.now() + 60_000, nonce: 'n' };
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
