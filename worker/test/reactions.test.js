import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../index.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  for (const migration of ['0001_feedback', '0002_visibility', '0003_reactions', '0004_admin_authors', '0005_feedback_owner', '0006_feedback_email', '0007_google_authors', '0008_edit_delete', '0009_comment_likes']) db.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), 'utf8'));
  const id = crypto.randomUUID(), privateId = crypto.randomUUID(), hiddenId = crypto.randomUUID();
  const insert = db.prepare('INSERT INTO feedback(id,type,message,visibility,is_hidden) VALUES (?,\'cheer\',\'응원\',?,?)');
  insert.run(id, 'public', 0); insert.run(privateId, 'private', 0); insert.run(hiddenId, 'public', 1);
  const env = {
    ALLOWED_ORIGINS: 'https://books.euiyun.com',
    SUBMISSIONS: { limit: async () => ({ success: true }) },
    TOTAL_SUBMISSIONS: { limit: async () => ({ success: true }) },
    INBOX_REQUESTS: { limit: async () => ({ success: true }) },
    DB: { prepare: sql => ({ bind: (...args) => ({
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
    }) }) },
  };
  const request = (path, method = 'GET', data, headers = {}) => worker.fetch(new Request(`https://test.example${path}`, {
    method, headers: { Origin: env.ALLOWED_ORIGINS, 'Content-Type': 'application/json', ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  }), env);
  return { db, env, request, id, privateId, hiddenId };
}

test('likes are idempotent per visitor, persist in the inbox, and can be removed', async () => {
  const { db, request, id } = setup();
  const path = `/api/feedback/${id}/likes`, visitorId = crypto.randomUUID();
  for (let i = 0; i < 2; i++) {
    const response = await request(path, 'PUT', { visitorId });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: 1, liked: true });
  }
  const other = crypto.randomUUID();
  await request(path, 'PUT', { visitorId: other });
  const inbox = await (await request(`/api/feedback/public?visitorId=${visitorId}`)).json();
  assert.equal(inbox.items.find(item => item.id === id).like_count, 2); assert.equal(inbox.items.find(item => item.id === id).liked, 1);
  assert.ok(!JSON.stringify(inbox).includes(other));
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await request(path, 'DELETE', { visitorId })).json(), { count: 1, liked: false });
  assert.deepEqual(await (await request(`${path}?visitorId=${other}`)).json(), { count: 1, liked: true });
  db.close();
});

test('comments preserve literal text, retry once, and paginate without overlap', async () => {
  const { db, request, id } = setup();
  const path = `/api/feedback/${id}/comments`;
  const comment = { id: crypto.randomUUID(), nickname: '<img src=x>', message: '<script>alert(1)</script>' };
  for (let i = 0; i < 2; i++) assert.equal((await request(path, 'POST', comment)).status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM feedback_comments').get().count, 1);
  for (let i = 0; i < 24; i++) await request(path, 'POST', { id: crypto.randomUUID(), message: `댓글 ${i}` });
  const first = await (await request(path)).json(), second = await (await request(`${path}?page=1`)).json();
  assert.equal(first.items.length, 20); assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 5); assert.equal(second.hasMore, false);
  const all = [...first.items, ...second.items];
  assert.equal(new Set(all.map(item => item.id)).size, 25);
  assert.equal(all.find(item => item.id === comment.id).message, comment.message);
  assert.equal((await (await request('/api/feedback/public')).json()).items.find(item => item.id === id).comment_count, 25);
  db.close();
});

test('comment likes count per visitor, stay on public posts, and go away with the comment', async () => {
  const { db, request, id, privateId, hiddenId } = setup();
  const commentId = crypto.randomUUID(), visitorId = crypto.randomUUID(), other = crypto.randomUUID();
  await request(`/api/feedback/${id}/comments`, 'POST', { id: commentId, message: '댓글' });
  const path = `/api/feedback/${id}/comments/${commentId}/likes`;
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await request(path, 'PUT', { visitorId })).json(), { count: 1, liked: true });
  assert.deepEqual(await (await request(path, 'PUT', { visitorId: other })).json(), { count: 2, liked: true });
  const read = async visitor => (await (await request(`/api/feedback/${id}/comments${visitor ? `?visitorId=${visitor}` : ''}`)).json()).items[0];
  const listed = await read(visitorId);
  assert.equal(listed.like_count, 2); assert.equal(listed.liked, 1);
  assert.ok(!JSON.stringify(listed).includes(other));
  assert.equal((await read()).liked, 0);
  assert.deepEqual(await (await request(path, 'DELETE', { visitorId })).json(), { count: 1, liked: false });
  // Post likes are separate, and a comment is only reachable through its own post.
  assert.equal((await (await request('/api/feedback/public')).json()).items.find(item => item.id === id).like_count, 0);
  for (const wrong of [`${hiddenId}/comments/${commentId}`, `${privateId}/comments/${commentId}`, `${id}/comments/${crypto.randomUUID()}`]) {
    assert.equal((await request(`/api/feedback/${wrong}/likes`, 'PUT', { visitorId })).status, 404);
  }
  assert.equal((await request(path, 'PUT', { visitorId: 'invalid' })).status, 400);
  assert.equal((await request(`/api/feedback/${id}/comments?visitorId=invalid`)).status, 400);
  assert.ok((await request(path, 'OPTIONS')).headers.get('Access-Control-Allow-Methods').includes('PUT'));
  db.prepare("UPDATE feedback SET visibility='private' WHERE id=?").run(id);
  assert.equal((await request(path, 'PUT', { visitorId })).status, 404);
  db.prepare("UPDATE feedback SET visibility='public' WHERE id=?").run(id);
  const key = 'a'.repeat(64), own = crypto.randomUUID();
  await request(`/api/feedback/${id}/comments`, 'POST', { id: own, message: '내 댓글' }, { 'X-Feedback-Owner': key });
  await request(`/api/feedback/${id}/comments/${own}/likes`, 'PUT', { visitorId });
  assert.equal((await request(`/api/feedback/${id}/comments/${own}`, 'DELETE', undefined, { 'X-Feedback-Owner': key })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feedback_comment_likes WHERE comment_id = ?').get(own).n, 0);
  db.close();
});

test('comments sort in either direction across pages', async () => {
  const { db, request, id } = setup();
  const insert = db.prepare('INSERT INTO feedback_comments(id,feedback_id,message,created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < 25; i++) insert.run(crypto.randomUUID(), id, String(i), new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 2) * 2)).toISOString());
  const all = async order => {
    const pages = await Promise.all([0, 1].map(async page => (await (await request(`/api/feedback/${id}/comments?page=${page}${order ? `&order=${order}` : ''}`)).json()).items));
    return pages.flat().map(item => item.id);
  };
  const ascending = await all('asc'), descending = await all('desc');
  assert.equal(new Set(ascending).size, 25);
  assert.deepEqual(ascending.toReversed(), descending);
  assert.deepEqual(await all(), descending);
  assert.equal((await request(`/api/feedback/${id}/comments?order=random`)).status, 400);
  db.close();
});

test('private, missing and subsequently private threads cannot be read or changed', async () => {
  const { db, request, id, privateId, hiddenId } = setup();
  await request(`/api/feedback/${id}/comments`, 'POST', { id: crypto.randomUUID(), message: '댓글' });
  db.prepare("UPDATE feedback SET visibility='private' WHERE id=?").run(id);
  for (const parent of [id, privateId, crypto.randomUUID()]) {
    for (const [suffix, method, body] of [
      ['comments', 'GET'], ['comments', 'POST', { id: crypto.randomUUID(), message: '댓글' }],
      [`likes?visitorId=${crypto.randomUUID()}`, 'GET'], ['likes', 'PUT', { visitorId: crypto.randomUUID() }], ['likes', 'DELETE', { visitorId: crypto.randomUUID() }],
    ]) assert.equal((await request(`/api/feedback/${parent}/${suffix}`, method, body)).status, 404);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM feedback_comments').get().count, 1);
  db.close();
});

test('validation, bounded requests, CORS, rate limiting and DB errors fail safely', async () => {
  const { db, env, request, id } = setup();
  const path = `/api/feedback/${id}/comments`;
  for (const data of [null, [], {}, { id: 'invalid', message: '댓글' }, { id: crypto.randomUUID(), message: ' ' }, { id: crypto.randomUUID(), message: 'x'.repeat(1001) }, { id: crypto.randomUUID(), message: '댓글', nickname: 'x'.repeat(41) }, { id: crypto.randomUUID(), message: '댓글', website: 'spam' }]) {
    assert.equal((await request(path, 'POST', data)).status, 400);
  }
  assert.equal((await request(path, 'POST', { message: 'x'.repeat(17000) })).status, 413);
  assert.equal((await request(path, 'POST', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await request(path, 'GET', undefined, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await request(`${path}?page=-1`)).status, 400);
  assert.equal((await request(`/api/feedback/${id}/likes`, 'PUT', { visitorId: 'invalid' })).status, 400);
  const preflight = await request(`/api/feedback/${id}/likes`, 'OPTIONS');
  assert.equal(preflight.status, 204); assert.ok(preflight.headers.get('Access-Control-Allow-Methods').includes('DELETE'));
  env.SUBMISSIONS.limit = async () => ({ success: false });
  assert.equal((await request(path, 'POST', { id: crypto.randomUUID(), message: '댓글' })).status, 429);
  env.INBOX_REQUESTS.limit = async () => ({ success: false });
  assert.equal((await request(path)).status, 429);
  env.INBOX_REQUESTS.limit = async () => ({ success: true });
  env.DB.prepare = () => { throw new Error('database secret'); };
  const failed = await request(path); assert.equal(failed.status, 503); assert.ok(!(await failed.text()).includes('secret'));
  db.close();
});

test('formerly hidden public posts allow comments and likes', async () => {
  const { db, request, hiddenId } = setup();
  const path = `/api/feedback/${hiddenId}`;
  assert.equal((await request(`${path}/comments`, 'POST', { id: crypto.randomUUID(), message: '댓글' })).status, 201);
  assert.equal((await (await request(`${path}/comments`)).json()).items.length, 1);
  assert.equal((await request(`${path}/likes`, 'PUT', { visitorId: crypto.randomUUID() })).status, 200);
  db.close();
});

test('only a new admin reply emails the post author, once, and never breaks the reply', async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const { mock } = await import('node:test');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'k', alg: 'RS256', use: 'sig' };
  const restore = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } }));
  const sign = email => new SignJWT({ email, email_verified: true }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer('https://accounts.google.com').setAudience('client').setSubject(email).setIssuedAt().setExpirationTime('1h').sign(privateKey);
  const { db, env, request, id } = setup();
  db.prepare("UPDATE feedback SET email = 'reader@example.com', message = '<원글>' WHERE id = ?").run(id);
  const sent = [];
  env.GOOGLE_CLIENT_ID = 'client';
  env.NOTIFY_FROM = 'noreply@books.euiyun.com';
  env.EMAIL = { send: async mail => { sent.push(mail); } };
  const admin = await sign('geniuskey@gmail.com'), reader = await sign('reader@gmail.com');
  const reply = (credential, commentId = crypto.randomUUID()) => request(`/api/feedback/${id}/comments`, 'POST', { id: commentId, message: '답변 <b>드립니다</b>' }, { Authorization: `Bearer ${credential}` });
  const retried = crypto.randomUUID();
  assert.equal((await reply(admin, retried)).status, 201);
  assert.equal((await reply(admin, retried)).status, 201);
  assert.equal((await reply(reader)).status, 201);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'reader@example.com');
  assert.equal(sent[0].from.email, 'noreply@books.euiyun.com');
  assert.ok(sent[0].text.includes('답변 <b>드립니다</b>'));
  assert.ok(sent[0].html.includes('답변 &lt;b&gt;드립니다&lt;/b&gt;') && sent[0].html.includes('&lt;원글&gt;'));
  env.EMAIL = { send: async () => { throw Object.assign(new Error('x'), { code: 'E_RECIPIENT_PLAN_RESTRICTED' }); } };
  const warn = mock.method(console, 'warn', () => {});
  assert.equal((await reply(admin)).status, 201);
  assert.ok(!JSON.stringify(warn.mock.calls).includes('reader@example.com'));
  delete env.EMAIL;
  assert.equal((await reply(admin)).status, 201);
  warn.mock.restore(); restore.mock.restore();
  db.close();
});
