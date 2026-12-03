import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { deleteMemberAccount } from '../apps/api/src/lib/account.ts';

const bucket = 'lost-pet-uploads';
const admin = () => createClient('http://127.0.0.1:54321', 'test-service-role-key', { auth: { autoRefreshToken: false, persistSession: false } });
const user = { id: '1b7e3c1a-2f10-4a8e-8d1e-0a4d5c9e7b21', email: 'Ada@Example.com' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Replaces fetch with a recorder that answers each Supabase call; `failOn` makes one call fail. */
async function withSupabase(run, { failOn } = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init.method ?? (input instanceof Request ? input.method : 'GET');
    const body = init.body ? String(init.body) : '';
    calls.push({ method, path: url.pathname, query: url.search, body });
    if (failOn && `${method} ${url.pathname}`.startsWith(failOn)) return json({ message: 'boom', error: 'boom' }, 500);
    if (url.pathname.endsWith('/rest/v1/lost_pet_searches')) return json([{ photo_paths: [`${user.id}/a.jpg`, 'someone-else/b.jpg'] }]);
    if (url.pathname.includes('/storage/v1/object/list/')) return json([{ name: 'a.jpg' }, { name: 'c.jpg' }]);
    if (url.pathname.includes('/storage/v1/object/lost-pet-uploads') && method === 'DELETE') return json([]);
    if (url.pathname.endsWith('/rest/v1/email_subscribers')) return new Response(null, { status: 204 });
    if (url.pathname.includes('/auth/v1/admin/users/')) return json({});
    return json({}, 404);
  };
  try { await run(calls); } finally { globalThis.fetch = original; }
}

test('deleting an account removes photos, newsletter rows, then the Auth user', async () => {
  await withSupabase(async (calls) => {
    assert.deepEqual(await deleteMemberAccount(admin(), bucket, user), { ok: true });
    const removed = calls.find((call) => call.method === 'DELETE' && call.path.includes('/storage/v1/object/lost-pet-uploads'));
    const paths = JSON.parse(removed.body).prefixes.sort();
    assert.deepEqual(paths, [`${user.id}/a.jpg`, `${user.id}/c.jpg`], 'only this member\'s own files, listed once each');
    const subscribers = calls.filter((call) => call.method === 'DELETE' && call.path.endsWith('/rest/v1/email_subscribers'));
    assert.equal(subscribers.length, 2);
    assert.ok(subscribers[0].query.includes(`member_id=eq.${user.id}`));
    assert.ok(subscribers[1].query.includes('email=eq.ada%40example.com'));
    const account = calls.findIndex((call) => call.method === 'DELETE' && call.path.endsWith(`/auth/v1/admin/users/${user.id}`));
    assert.equal(account, calls.length - 1, 'the account is deleted last');
    assert.equal(JSON.parse(calls[account].body).should_soft_delete, false, 'a hard delete, not a soft one');
  });
});

test('a failed cleanup step stops before the account is deleted so it can be retried', async () => {
  await withSupabase(async (calls) => {
    assert.deepEqual(await deleteMemberAccount(admin(), bucket, user), { ok: false, reason: 'failed', step: 'newsletter' });
    assert.equal(calls.some((call) => call.path.includes('/auth/v1/admin/users/')), false);
  }, { failOn: 'DELETE /rest/v1/email_subscribers' });
});
