// Health checks use one status, byte and identity policy in all environments.
export const DEFAULT_HEALTH_TIMEOUT_MS = 4000;

function assessBody(app, text) {
  const mismatch = {ok:false, status:200, reason:'SERVICE_IDENTITY_MISMATCH'};
  const success = {ok:true, status:200};
  if (app.healthText) {
    const matches = app.healthTextMode === 'contains'
      ? text.includes(app.healthText)
      : text.trim() === app.healthText.trim();
    return matches ? success : mismatch;
  }
  let body;
  try { body = JSON.parse(text); }
  catch { return {ok:false, status:200, reason:'NOT_JSON'}; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return mismatch;
  const keys = app.healthKeys ?? [];
  const missing = keys.filter(key => !Object.hasOwn(body, key));
  if (missing.length) return {ok:false, status:200, reason:'MISSING_HEALTH_KEYS', missing};
  const expected = Object.entries(app.healthExpected ?? {});
  if (!keys.length && !expected.length) return mismatch;
  return expected.every(([key, value]) => Object.hasOwn(body, key) && Object.is(body[key], value))
    ? success : mismatch;
}

export async function probeServiceHealth(app, {fetcher=fetch, maxBytes=64*1024, head=false}={}) {
  const deadline = AbortSignal.timeout(app.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
  const signal = app.healthSignal ? AbortSignal.any([deadline, app.healthSignal]) : deadline;
  try {
    const url = new URL(app.healthPath, app.target);
    if (url.origin !== new URL(app.target).origin) return {ok:false, reason:'INVALID_HEALTH_PATH'};
    const response = await fetcher(url, {method:head?'HEAD':'GET', redirect:'manual', signal});
    if (response.status !== 200 || head) {
      await response.body?.cancel();
      return response.status === 200 ? {ok:true, status:200} : {ok:false, status:response.status, reason:'HTTP_ERROR'};
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > maxBytes) return {ok:false, status:200, reason:'RESPONSE_TOO_LARGE'};
      chunks.push(chunk);
    }
    return assessBody(app, Buffer.concat(chunks, size).toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    const expired = signal.aborted || ['TimeoutError','AbortError'].includes(error.name);
    return {ok:false, reason:expired?'TIMEOUT':error.cause?.code || error.code || 'CONNECTION_FAILED'};
  }
}
