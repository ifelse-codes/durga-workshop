// Short-lived credentials for one workshop job, all derived from one Worker secret.
// The build job and the verify job get different keys, so the builder cannot sign a proof.
import { fromB64url, hmac, hmacOk, toB64url, utf8 } from './bytes.ts';
import { isFilmWhich, type FilmWhich } from './films.ts';

export type JobKind = 'build' | 'verify';
export interface Job { installationId: string; runId: string; attempt: number; kind: JobKind; expiresAt: number; nonce: string }

export const isJob = (j: any): j is Job =>
  j && typeof j.installationId === 'string' && j.installationId !== '' && typeof j.runId === 'string' && j.runId !== '' &&
  Number.isInteger(j.attempt) && (j.kind === 'build' || j.kind === 'verify') &&
  Number.isFinite(j.expiresAt) && typeof j.nonce === 'string' && j.nonce !== '';

/** Token an agent uses to call the AI gateway. Only the build job gets one. */
export async function mintToken(master: string, job: Job): Promise<string> {
  const body = toB64url(utf8(JSON.stringify(job)));
  return `${body}.${await hmac(master, `token.v1.${body}`)}`;
}
export async function readToken(master: string, token: string, now: number): Promise<Job | null> {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  if (!(await hmacOk(master, `token.v1.${body}`, sig))) return null;
  const raw = fromB64url(body);
  if (!raw) return null;
  const job = JSON.parse(new TextDecoder().decode(raw));
  return isJob(job) && job.expiresAt > now ? job : null;
}

const jobLine = (j: Job) => JSON.stringify([j.installationId, j.runId, j.attempt, j.kind, j.expiresAt, j.nonce]);

/** Key a job uses to sign its one result message. */
export const callbackKey = (master: string, job: Job) => hmac(master, `callback-key.v1.${jobLine(job)}`);
export const signCallback = (jobKey: string, rawBody: string) => hmac(jobKey, `callback.v1.${rawBody}`);

export interface CallbackBody { job: Job; result: unknown }

/**
 * Checks signature, shape and expiry. The caller must still check that this exact job is the one the run is
 * waiting for, and use up its nonce, inside the run's Durable Object.
 */
export async function readCallback(master: string, rawBody: string, signature: string, now: number): Promise<CallbackBody | null> {
  let body: any;
  try { body = JSON.parse(rawBody); } catch { return null; }
  if (!isJob(body?.job) || body.job.expiresAt <= now) return null;
  const ok = await hmacOk(await callbackKey(master, body.job), `callback.v1.${rawBody}`, signature);
  return ok ? { job: body.job, result: body.result } : null;
}

/** What a job signs for one film upload. The job ID, side, length and body hash are all covered. */
export const filmText = (jobId: string, which: FilmWhich, bytes: number, sha256: string) =>
  `film.v1.${jobId}.${which}.${bytes}.${sha256}`;
export const signFilm = (jobKey: string, jobId: string, which: FilmWhich, bytes: number, sha256: string) =>
  signCallback(jobKey, filmText(jobId, which, bytes, sha256));

/** Checks a film upload the same way a result callback is checked: same key, expiry and verify job only. */
export async function readFilmCallback(master: string, rawJob: string, which: FilmWhich, bytes: number, sha256: string, signature: string, now: number): Promise<Job | null> {
  if (!isFilmWhich(which) || !Number.isSafeInteger(bytes) || bytes < 0 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  let job: any;
  try { job = JSON.parse(rawJob); } catch { return null; }
  if (!isJob(job) || job.kind !== 'verify' || job.expiresAt <= now) return null;
  const ok = await hmacOk(await callbackKey(master, job), `callback.v1.${filmText(job.nonce, which, bytes, sha256)}`, signature);
  return ok ? job : null;
}
