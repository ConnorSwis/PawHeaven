import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// The API's own imports have no file extension (Wrangler adds it), so add `.ts` for Node.
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) {
  try { return await next(specifier, context); }
  catch (error) { if (specifier.startsWith('.')) return next(specifier + '.ts', context); throw error; }
}`)}`);

const { default: api } = await import('../apps/api/src/index.ts');
const { startedFromRecentEmailLink } = await import('../apps/api/src/lib/session.ts');
const { readRecoveryLink } = await import('../apps/web/src/app/auth/recovery-link.ts');

const origin = 'http://localhost:4321';
const env = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_KEY: 'test-publishable-key', ALLOWED_ORIGINS: origin, WORKERS_DEV_SUBDOMAIN: 'example.workers.dev', DEPLOYMENT_TARGET: 'local', SITE_URL: 'https://pawheaven.online' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const now = () => Math.floor(Date.now() / 1000);
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken = (method = 'otp', timestamp = now()) => `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: 'user-1', exp: now() + 3600, amr: [{ method, timestamp }] })}.c2lnbmF0dXJl`;
const member = { id: 'user-1', email: 'ada@example.com', app_metadata: {}, user_metadata: {} };
const resetBody = (overrides = {}) => ({ accessToken: accessToken(), refreshToken: 'refresh-token', password: 'New-Passw0rd!', ...overrides });

/** Replaces fetch with a recorder; `answer` can override what Supabase replies to any call. */
async function withSupabase(run, answer = () => undefined) {
  const original = globalThis.fetch;
  const originalError = console.error;
  const calls = [];
  const logs = [];
  console.error = (line) => logs.push(String(line));
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const call = { method: init.method ?? 'GET', path: url.pathname, query: url.searchParams, body: init.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const override = await answer(call);
    if (override) return override;
    if (call.path === '/auth/v1/recover') return json({});
    if (call.path === '/auth/v1/user') return json(member);
    if (call.path === '/auth/v1/logout') return new Response(null, { status: 204 });
    return json({}, 404);
  };
  try { await run(calls, logs); } finally { globalThis.fetch = original; console.error = originalError; }
}

/** Sends one request through the whole Worker and collects the work it left running afterwards. */
async function post(path, body, { headers = { Origin: origin } } = {}) {
  const pending = [];
  const request = new Request(`http://localhost:8787/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const response = await api.fetch(request, env, { waitUntil: (work) => pending.push(work) });
  return { status: response.status, body: await response.json(), cookies: response.headers.getSetCookie(), cors: response.headers.get('Access-Control-Allow-Origin'), settled: () => Promise.all(pending) };
}

const changedPassword = (calls) => calls.some((call) => call.method === 'PUT' && call.path === '/auth/v1/user');

test('a reset request emails a link that returns to the reset page', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/forgot-password', { email: '  Ada@Example.com ' });
    await reply.settled();
    assert.equal(reply.status, 202);
    assert.equal(reply.cors, origin);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/auth/v1/recover');
    assert.equal(calls[0].body.email, 'ada@example.com');
    assert.equal(calls[0].query.get('redirect_to'), 'https://pawheaven.online/reset-password');
  });
});

test('the answer is identical whether Supabase sends, refuses, or fails, and logs no address', async () => {
  const replies = [];
  for (const answer of [() => undefined, () => json({ code: 'over_email_send_rate_limit', msg: 'wait before trying ada@example.com' }, 429), () => json({ code: 'unexpected_failure', msg: 'Error sending recovery email to ada@example.com' }, 500)]) {
    await withSupabase(async (calls, logs) => {
      const reply = await post('/auth/forgot-password', { email: 'ada@example.com' });
      await reply.settled();
      replies.push([reply.status, reply.body]);
      assert.equal(logs.some((line) => line.includes('ada@example.com')), false);
    }, answer);
  }
  assert.deepEqual(replies[1], replies[0]);
  assert.deepEqual(replies[2], replies[0]);
});

test('the reply does not wait for the email, so its timing cannot reveal an account', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await withSupabase(async () => {
    const reply = await post('/auth/forgot-password', { email: 'ada@example.com' });
    assert.equal(reply.status, 202);
    release(json({}));
    await reply.settled();
  }, () => held);
});

test('a malformed address is refused without calling Supabase', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/forgot-password', { email: 'not-an-address' });
    assert.equal(reply.status, 400);
    assert.ok(reply.body.fieldErrors.email);
    assert.equal(calls.length, 0);
  });
});

test('both recovery writes need an allowed Origin', async () => {
  await withSupabase(async (calls) => {
    for (const path of ['/auth/forgot-password', '/auth/reset-password']) {
      assert.equal((await post(path, {}, { headers: {} })).status, 403);
      assert.equal((await post(path, {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
    }
    assert.equal(calls.length, 0);
  });
});

test('a reset link sets the password, ends every session, and clears this browser\'s cookies', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/reset-password', resetBody());
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { ok: true, signedOutEverywhere: true });
    const update = calls.findIndex((call) => call.method === 'PUT' && call.path === '/auth/v1/user');
    assert.equal(calls[update].body.password, 'New-Passw0rd!');
    const signOut = calls.findIndex((call) => call.path === '/auth/v1/logout');
    assert.ok(signOut > update);
    assert.equal(calls[signOut].query.get('scope'), 'global');
    assert.equal(reply.cookies.length, 2);
    assert.ok(reply.cookies.every((cookie) => cookie.includes('Max-Age=0')));
  });
});

test('a failed sign-out is reported, not hidden', async () => {
  await withSupabase(async () => {
    const reply = await post('/auth/reset-password', resetBody());
    assert.deepEqual(reply.body, { ok: true, signedOutEverywhere: false });
  }, (call) => (call.path === '/auth/v1/logout' ? json({ msg: 'boom' }, 500) : undefined));
});

test('a weak password is refused before the link is touched', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/reset-password', resetBody({ password: 'short' }));
    assert.equal(reply.status, 400);
    assert.ok(reply.body.fieldErrors.password);
    assert.equal(calls.length, 0);
  });
});

test('only a recent email-link session can set a password without the current one', async () => {
  for (const token of [accessToken('password'), accessToken('otp', now() - 2 * 3600)]) {
    await withSupabase(async (calls) => {
      const reply = await post('/auth/reset-password', resetBody({ accessToken: token }));
      assert.equal(reply.status, 401);
      assert.equal(changedPassword(calls), false);
    });
  }
  assert.equal(startedFromRecentEmailLink(accessToken('recovery')), true);
  assert.equal(startedFromRecentEmailLink('not-a-token'), false);
});

test('staff, superuser, and blocked accounts cannot use the public reset', async () => {
  const cases = [
    { user: { ...member, app_metadata: { role: 'staff' } }, status: 403 },
    { user: { ...member, app_metadata: { role: 'admin' } }, status: 403 },
    { user: { ...member, app_metadata: { role: 'superuser' } }, status: 403 },
    { user: { ...member, banned_until: new Date(Date.now() + 86_400_000).toISOString() }, status: 401 },
  ];
  for (const { user, status } of cases) {
    await withSupabase(async (calls) => {
      const reply = await post('/auth/reset-password', resetBody());
      assert.equal(reply.status, status);
      assert.equal(changedPassword(calls), false);
    }, (call) => (call.path === '/auth/v1/user' ? json(user) : undefined));
  }
});

test('a rejected session reads as an expired link; an outage asks the member to try again', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/reset-password', resetBody());
    assert.equal(reply.status, 401);
    assert.match(reply.body.message, /expired or has already been used/);
    assert.equal(changedPassword(calls), false);
  }, () => json({ code: 'session_not_found', msg: 'Session not found' }, 403));
  await withSupabase(async () => {
    assert.equal((await post('/auth/reset-password', resetBody())).status, 503);
  }, () => json({ msg: 'down' }, 500));
  await withSupabase(async (calls) => {
    assert.equal((await post('/auth/reset-password', { password: 'New-Passw0rd!' })).status, 401);
    assert.equal(calls.length, 0);
  });
});

test('reusing the current password is explained on the password field', async () => {
  await withSupabase(async (calls) => {
    const reply = await post('/auth/reset-password', resetBody());
    assert.equal(reply.status, 400);
    assert.match(reply.body.fieldErrors.password, /have not been using/);
    assert.equal(calls.some((call) => call.path === '/auth/v1/logout'), false);
  }, (call) => (call.method === 'PUT' ? json({ code: 'same_password', error_code: 'same_password', msg: 'New password should be different' }, 422) : undefined));
});

test('setting a password without the current one needs an emailed invitation or reset session', async () => {
  const signedIn = (token) => ({ headers: { Origin: origin, Cookie: `ph_access=${token}; ph_refresh=refresh-token` } });
  for (const method of ['otp', 'invite', 'recovery']) {
    await withSupabase(async (calls) => {
      assert.equal((await post('/auth/password', { password: 'New-Passw0rd!' }, signedIn(accessToken(method)))).status, 200);
      assert.equal(changedPassword(calls), true);
    });
  }
  for (const token of [accessToken('password'), accessToken('otp', now() - 2 * 3600)]) {
    await withSupabase(async (calls) => {
      const reply = await post('/auth/password', { password: 'New-Passw0rd!' }, signedIn(token));
      assert.equal(reply.status, 403);
      assert.match(reply.body.message, /new invitation or password reset email/);
      assert.equal(changedPassword(calls), false);
    });
  }
});

test('the reset page tells a good link from a used, expired, or missing one', () => {
  assert.deepEqual(readRecoveryLink('#access_token=a&refresh_token=r&type=recovery'), { kind: 'ready', accessToken: 'a', refreshToken: 'r' });
  assert.deepEqual(readRecoveryLink('#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired'), { kind: 'expired' });
  for (const hash of ['', '#', '#access_token=a', '#access_token=a&refresh_token=r&type=signup']) assert.deepEqual(readRecoveryLink(hash), { kind: 'missing' });
});
