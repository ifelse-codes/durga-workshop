// The verify job. It runs in its own workflow run, from a clean clone, after the builder has gone.
// It decides nothing itself: Praman gives the verdict, and anything unexpected is "not proven".
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { MAX_FILM_BYTES } from '../worker/src/films.ts';
import { signCallback, signFilm } from '../worker/src/jobs.ts';

const HASH = /^[0-9a-f]{40}$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
export const PRAMAN_PIN = '81732f25006af7377011c0875567f3965fd055fe';
class NotProven extends Error {}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 20_000_000, stdio: ['ignore', 'pipe', 'pipe'] });

/** Unpacks shop/ exactly as it is in one commit. The working copy is never used. */
export function unpack(repo, commit, into) {
  mkdirSync(into, { recursive: true });
  const tar = execFileSync('git', ['archive', '--format=tar', commit, 'shop'], { cwd: repo, maxBuffer: 50_000_000 });
  execFileSync('tar', ['-x', '-C', into], { input: tar });
  return join(into, 'shop');
}
export function serve(root) {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const file = join(root, path.endsWith(sep) ? join(path, 'index.html') : path);
    if (req.method !== 'GET' || !file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      // Browsers ask for an icon on their own. That must not look like a page fault.
      res.writeHead(path === '/favicon.ico' ? 204 : 404); return res.end();
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((d) => { server.close(d); server.closeAllConnections(); }) })));
}
/** Praman gets a clean environment: no job key, no token. */
export function praman(home, scenario, out, timeoutMs) {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  return new Promise((ok, no) => {
    // Its own process group, so a timeout also stops the browsers Praman started. They hold its output pipes,
    // so we finish on 'exit', not 'close': waiting for the pipes is how the verify job once hung until GitHub cancelled it.
    const child = spawn(process.execPath, [join(home, 'dist/cli.js'), 'scenario-verify', scenario, '-o', out, '--summary'], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let log = '', done = false; const add = (d) => { log = (log + d).slice(-20_000); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const stopAll = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { console.log('Praman ran out of time and was stopped.'); stopAll(); }, timeoutMs);
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); stopAll(); child.stdout.destroy(); child.stderr.destroy(); ok({ code, log }); };
    child.once('error', (e) => { if (done) return; done = true; clearTimeout(timer); no(e); });
    child.once('exit', (code) => finish(code));
  });
}

const WORDS = { passed: 'passed', failed: 'failed', insufficient_evidence: 'not_proven' };
const EXITS = { 0: 'passed', 1: 'failed', 2: 'not_proven' };

export async function verify({ repo, spec, pramanHome, timeoutMs = 240_000, film: makeFilm, uploadFilm: sendFilm }) {
  const started = Date.now(), work = mkdtempSync(join(tmpdir(), 'durga-verify-')), open = [];
  const base = { commit: spec.commit, beforeCommit: spec.beforeCommit, pramanVersion: PRAMAN_PIN, beforeVideoUrl: null, afterVideoUrl: null };
  try {
    if (![spec.commit, spec.beforeCommit].every((h) => HASH.test(h))) throw new NotProven('The commits are not valid.');
    if (git(repo, 'rev-parse', 'HEAD').trim() !== spec.commit) throw new NotProven('This clone is not at the commit being proved.');
    if (git(pramanHome, 'rev-parse', 'HEAD').trim() !== PRAMAN_PIN) throw new NotProven('Praman is not the pinned version.');
    if (!/^proof\/[A-Za-z0-9-]+\/scenario\.json$/.test(spec.scenarioPath)) throw new NotProven('The test path is not valid.');
    const text = git(repo, 'show', `${spec.commit}:${spec.scenarioPath}`);
    if (createHash('sha256').update(text).digest('hex') !== spec.testsSha) throw new NotProven('The tests are not the ones Quality wrote.');
    const { title, change, steps, checks, requirements, regressionCheck } = JSON.parse(text);

    const before = await serve(unpack(repo, spec.beforeCommit, join(work, 'before'))); open.push(before);
    const after = await serve(unpack(repo, spec.commit, join(work, 'after'))); open.push(after);
    // Everything that decides how strict the run is comes from here, never from the repository.
    const scenario = { mode: 'repair', baselineKind: 'historical', repeats: 2, beforeUrl: before.url, afterUrl: after.url,
      title, change, steps, checks, requirements, regressionCheck, target: { executable: 'git', args: ['rev-parse', 'HEAD'], cwd: repo } };
    const file = join(work, 'scenario.json'), out = join(work, 'out');
    writeFileSync(file, JSON.stringify(scenario));
    console.log('Praman started.');
    const t0 = Date.now(), { code, log } = await praman(pramanHome, file, out, timeoutMs);
    console.log(`Praman finished with exit ${code} after ${Math.round((Date.now() - t0) / 1000)} s.`);
    if (!existsSync(join(out, 'proof.json'))) throw new NotProven(`Praman stopped before a verdict (exit ${code}). ${log.split('\n').find((l) => /error/i.test(l))?.slice(0, 200) ?? ''}`.trim());
    const proof = JSON.parse(readFileSync(join(out, 'proof.json'), 'utf8'));
    const verdict = WORDS[proof.verdict];
    if (!verdict || EXITS[code] !== verdict) throw new NotProven('Praman gave two different answers.');

    const runs = [...(proof.after ?? [])];
    const results = checks.map((c) => {
      const seen = runs.map((r) => r.checks?.find((x) => x.id === c.id));
      const all = seen.map((s) => WORDS[s?.verdict] ?? 'not_proven');
      return { id: c.id, requirementIds: requirements.filter((r) => r.checks.includes(c.id)).map((r) => r.id),
        verdict: all.includes('failed') ? 'failed' : all.length && all.every((v) => v === 'passed') ? 'passed' : 'not_proven',
        evidence: String(seen.find((s) => s && s.verdict !== 'passed')?.evidence ?? seen[0]?.evidence ?? '').slice(0, 300) };
    });

    // A film is never evidence. If it cannot be made or sent, the proof is unchanged and that film is missing.
    let beforeVideoUrl = null, afterVideoUrl = null;
    try {
      const out = { before: join(work, 'before.mp4'), after: join(work, 'after.mp4') };
      console.log('Filming the old and new versions.');
      const filmed = await (makeFilm ?? (async () => (await import('./film.mjs')).film({ repo, spec, scenario, pramanHome, out })))({ repo, spec, scenario, pramanHome, out });
      const send = async (which, path) => {
        if (typeof path !== 'string' || !existsSync(path) || statSync(path).size > MAX_FILM_BYTES) return null;
        if (!sendFilm) return null;
        try { return await sendFilm({ which, path, type: 'video/mp4' }); }
        catch (e) { console.error('The film could not be sent:', e?.code ?? e?.name ?? 'unknown'); return null; }
      };
      [beforeVideoUrl, afterVideoUrl] = await Promise.all([send('before', filmed?.before), send('after', filmed?.after)]);
    } catch (e) {
      console.error('The film could not be made:', e?.code ?? e?.name ?? 'unknown');
    }
    const url = (v) => typeof v === 'string' && v !== '' ? v : null;
    return { ...base, beforeVideoUrl: url(beforeVideoUrl), afterVideoUrl: url(afterVideoUrl), verdict, reason: String(proof.reason ?? '').slice(0, 500), checks: results,
      failedBefore: proof.before?.checks?.find((c) => c.id === regressionCheck)?.verdict === 'failed', seconds: Math.round((Date.now() - started) / 1000) };
  } catch (e) {
    // Logs are public, and an error message can quote a file. Only its kind is printed.
    if (!(e instanceof NotProven)) console.error('The check could not run:', e?.code ?? e?.name ?? 'unknown');
    return { ...base, verdict: 'not_proven', reason: e instanceof NotProven ? e.message : 'The check could not run.', checks: [], failedBefore: false, seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    await Promise.all(open.map((s) => s.close()));
    rmSync(work, { recursive: true, force: true });
  }
}

export async function uploadFilm({ url, key, job, which, path, type = 'video/mp4' }) {
  if (which !== 'before' && which !== 'after') throw new Error('The film side is not valid.');
  const bytes = readFileSync(path);
  if (bytes.length > MAX_FILM_BYTES) throw new Error('The film is too large.');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const signature = await signFilm(key, job.nonce, which, bytes.length, sha256);
  const r = await fetch(`${url}/jobs/film?which=${which}`, { method: 'POST', body: bytes,
    headers: { 'content-type': type, 'content-length': String(bytes.length), 'x-durga-job': JSON.stringify(job), 'x-durga-signature': signature } });
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new Error(`The film could not be uploaded (${r.status}).`); }
  let answer;
  try { answer = await r.json(); } catch { throw new Error('The film upload answer could not be read.'); }
  return typeof answer?.url === 'string' && answer.url !== '' ? answer.url : null;
}

export async function report({ url, key, job, result }) {
  const body = JSON.stringify({ job, result });
  const signature = await signCallback(key, body);
  let last = '';
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((d) => setTimeout(d, 1000 * 2 ** i));
    try {
      const r = await fetch(`${url}/jobs/result`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-durga-signature': signature } });
      if (r.ok) return (await r.json()).state;
      last = `status ${r.status}`;
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e.message; }
  }
  throw new Error(`The result could not be delivered (${last}).`);
}

/** Trades GitHub's sign-in token for this job's details. Nothing secret is ever an input or an environment variable. */
export async function collect({ url, jobId, idTokenUrl, idTokenKey }) {
  const ask = new URL(idTokenUrl); ask.searchParams.set('audience', url);
  const id = await fetch(ask, { headers: { authorization: `Bearer ${idTokenKey}` } });
  if (!id.ok) throw new Error(`GitHub gave no sign-in token (${id.status}).`);
  const r = await fetch(`${url}/jobs/claim`, { method: 'POST', body: JSON.stringify({ job: jobId }), headers: { 'content-type': 'application/json', authorization: `Bearer ${(await id.json()).value}` } });
  if (!r.ok) throw new Error(`The job could not be collected (${r.status}).`);
  return r.json();
}
/** A fresh copy of the public repo at one commit. Only this project's Bitbucket workspace is allowed. */
export function clone(repoUrl, commit, into) {
  if (!/^https:\/\/bitbucket\.org\/idurga\/[a-z0-9-]+$/.test(repoUrl) || !HASH.test(commit)) throw new Error('The repository address is not allowed.');
  git(process.cwd(), 'clone', '--quiet', '--no-checkout', repoUrl, into);
  git(into, 'checkout', '--quiet', '--detach', commit);
  return into;
}

if (import.meta.main) {
  const need = (n) => { const v = process.env[n]; delete process.env[n]; if (!v) throw new Error(`${n} is missing.`); return v; };
  const url = need('DURGA_URL'), pramanHome = need('PRAMAN_HOME');
  const { job, key, spec } = await collect({ url, jobId: need('DURGA_JOB'), idTokenUrl: need('ACTIONS_ID_TOKEN_REQUEST_URL'), idTokenKey: need('ACTIONS_ID_TOKEN_REQUEST_TOKEN') });
  const repo = clone(spec.repoUrl, spec.commit, join(mkdtempSync(join(tmpdir(), 'durga-clone-')), 'repo'));
  const result = await verify({ repo, spec, pramanHome, uploadFilm: (o) => uploadFilm({ url, key, job, ...o }) });
  // This log is public: the verdict only, never page text or customer words.
  console.log(`Verdict: ${result.verdict}`);
  console.log(`Delivered: ${await report({ url, key, job, result })}`);
}
