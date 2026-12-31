import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import worker from '../index.js';

const origin = 'https://books.euiyun.com';
const client = 'test-client.apps.googleusercontent.com';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'test-google-key', alg: 'RS256', use: 'sig' };
mock.method(globalThis, 'fetch', async (url) => {
  assert.equal(String(url), 'https://www.googleapis.com/oauth2/v3/certs');
  return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } });
});
after(() => mock.restoreAll());

async function token(claims = {}, key = privateKey) {
  return new SignJWT({ email: 'geniuskey@gmail.com', email_verified: true, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-google-key' })
    .setIssuer(claims.iss || 'https://accounts.google.com').setAudience(claims.aud || client)
    .setSubject(claims.sub || 'google-user').setIssuedAt().setExpirationTime(claims.exp || '1h').sign(key);
}
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_feedback.sql', import.meta.url), 'utf8'));
  const legacy = crypto.randomUUID();
  db.prepare('INSERT INTO feedback(id,type,message) VALUES (?, ?, ?)').run(legacy, 'cheer', '기존 비공개 글');
  db.exec(readFileSync(new URL('../migrations/0002_visibility.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_reactions.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0004_admin_authors.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0005_feedback_owner.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0006_feedback_email.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0007_google_authors.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0008_edit_delete.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0009_comment_likes.sql', import.meta.url), 'utf8'));
  const publicId = crypto.randomUUID();
  const hiddenId = crypto.randomUUID();
  const insert = db.prepare('INSERT INTO feedback(id,type,message,visibility,is_hidden,page_url) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(publicId, 'request', '<script>alert(1)</script>', 'public', 0, 'https://memorybook.euiyun.com/');
  insert.run(hiddenId, 'cheer', '숨긴 공개 글', 'public', 1, '');
  const env = {
    ALLOWED_ORIGINS: origin, GOOGLE_CLIENT_ID: client,
    INBOX_REQUESTS: { limit: async () => ({ success: true }) },
    DB: { prepare: sql => ({ bind: (...args) => ({
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
    }) }) },
  };
  const request = (path, credential, options = {}) => worker.fetch(new Request(`https://test.example${path}`, {
    ...options, headers: { Origin: origin, ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...options.headers },
  }), env);
  return { db, env, request, legacy, publicId, hiddenId };
}

test('public API returns all public rows including formerly hidden posts, never private columns or old private messages', async () => {
  const { db, request, publicId, hiddenId, legacy } = setup();
  const response = await request('/api/feedback/public?scope=all');
  assert.equal(response.status, 200);
  const { items } = await response.json();
  assert.deepEqual(new Set(items.map(i => i.id)), new Set([publicId, hiddenId]));
  assert.ok(!Object.hasOwn(items[0], 'page_url'));
  assert.ok(!Object.hasOwn(items[0], 'read_at'));
  assert.equal(db.prepare('SELECT visibility FROM feedback WHERE id=?').get(legacy).visibility, 'private');
  db.close();
});

test('only Google-signed, unexpired, correct-audience, verified admin email tokens grant access', async () => {
  const { db, request, env } = setup();
  const alternate = await generateKeyPair('RS256');
  const rejected = [undefined, 'forged', await token({ email: 'reader@gmail.com' }), await token({ email_verified: false }),
    await token({ aud: 'other-client.apps.googleusercontent.com' }), await token({ iss: 'https://evil.example' }),
    await token({ exp: Math.floor(Date.now() / 1000) - 60 }), await token({}, alternate.privateKey)];
  for (const credential of rejected) {
    const response = await request('/api/admin/feedback', credential);
    assert.equal(response.status, 401);
    assert.ok(!(await response.text()).includes('기존 비공개 글'));
  }
  const response = await request('/api/admin/feedback', await token());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).items.length, 3);
  env.GOOGLE_CLIENT_ID = '';
  assert.equal((await request('/api/admin/feedback', await token())).status, 503);
  db.close();
});

test('removed moderation actions and filters are rejected while private posts stay private', async () => {
  const { db, request, legacy } = setup();
  const credential = await token();
  for (const action of ['read', 'unread', 'hide', 'restore', 'publish']) {
    const response = await request(`/api/admin/feedback/${legacy}`, credential, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
    assert.equal(response.status, 405);
  }
  for (const scope of ['unread', 'hidden']) assert.equal((await request(`/api/admin/feedback?scope=${scope}`, credential)).status, 400);
  const response = await request('/api/admin/feedback?scope=private', credential);
  assert.deepEqual((await response.json()).items.map(item => item.id), [legacy]);
  assert.equal(db.prepare('SELECT visibility FROM feedback WHERE id=?').get(legacy).visibility, 'private');
  assert.equal((await request('/api/feedback/public?page=-1')).status, 400);
  assert.equal((await request('/api/feedback/public?type=invalid')).status, 400);
  db.close();
});

test('pagination and CORS for Authorization headers', async () => {
  const { db, request } = setup();
  for (let i = 0; i < 24; i++) db.prepare('INSERT INTO feedback(id,type,message,visibility) VALUES (?,?,?,?)').run(crypto.randomUUID(), 'cheer', `응원 ${i}`, 'public');
  const first = await (await request('/api/feedback/public')).json();
  const second = await (await request('/api/feedback/public?page=1')).json();
  assert.equal(first.items.length, 20); assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 6); assert.equal(second.hasMore, false);
  const ids = new Set([...first.items, ...second.items].map(i => i.id));
  assert.equal(ids.size, 26);
  const preflight = await request('/api/admin/feedback', undefined, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.ok(preflight.headers.get('Access-Control-Allow-Headers').includes('Authorization'));
  db.close();
});

test('only verified administrators get author badges; any Google reader gets a sign-in badge', async () => {
  const { db, env, request, publicId } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const valid = await token();
  const reader = await token({ email: 'reader@gmail.com' });
  const unverified = await token({ email: 'reader@gmail.com', email_verified: false });
  for (const path of ['/api/feedback', `/api/feedback/${publicId}/comments`]) {
    for (const [credential, expected] of [[undefined, 201], [valid, 201], ['forged', 401], [reader, 201], [unverified, 401], [await token({ exp: Math.floor(Date.now() / 1000) - 60 }), 401]]) {
      const id = crypto.randomUUID();
      const response = await request(path, credential, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, type: 'cheer', visibility: 'public', message: 'author test', nickname: '관리자', is_admin: 1 }) });
      assert.equal(response.status, expected);
      const table = path.endsWith('/comments') ? 'feedback_comments' : 'feedback';
      const row = db.prepare(`SELECT is_admin, author_sub FROM ${table} WHERE id = ?`).get(id);
      if (expected === 201) {
        assert.equal(row.is_admin, credential === valid ? 1 : 0);
        assert.equal(row.author_sub, credential ? 'google-user' : null);
      } else assert.equal(row, undefined);
    }
    const listing = await (await request(path.endsWith('/comments') ? path : '/api/feedback/public')).json();
    assert.ok(listing.items.some(item => item.is_admin === 1));
    assert.ok(listing.items.some(item => item.google === 1 && item.is_admin === 0));
    assert.ok(!JSON.stringify(listing).includes('google-user'));
  }
  db.close();
});

test('a Google sign-in finds its own posts from any browser, combined with the browser key', async () => {
  const { db, env, request } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const reader = await token({ email: 'reader@gmail.com' });
  const key = 'c'.repeat(64);
  const post = (id, credential, headers = {}) => request('/api/feedback', credential, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ id, type: 'request', message: '비공개 의견', visibility: 'private' }),
  });
  const signed = crypto.randomUUID(), anonymous = crypto.randomUUID();
  assert.equal((await post(signed, reader)).status, 201);
  assert.equal((await post(anonymous, undefined, { 'X-Feedback-Owner': key })).status, 201);
  const elsewhere = await (await request('/api/feedback/mine', reader)).json();
  assert.deepEqual(elsewhere.items.map(row => row.id), [signed]);
  const both = await (await request('/api/feedback/mine', reader, { headers: { 'X-Feedback-Owner': key } })).json();
  assert.deepEqual(new Set(both.items.map(row => row.id)), new Set([signed, anonymous]));
  assert.ok(!JSON.stringify(both).includes('google-user'));
  const other = await token({ email: 'other@gmail.com', sub: 'x' });
  assert.equal((await request('/api/feedback/mine', 'forged')).status, 401);
  assert.equal((await request('/api/feedback/mine', other)).status, 200);
  assert.equal(elsewhere.admin, undefined);
  assert.equal((await (await request('/api/feedback/mine', await token())).json()).admin, true);
  db.close();
});

test('aggregate count includes private posts without exposing their details or changing with filters', async () => {
  const { db, request } = setup();
  for (const query of ['', '?type=error', '?page=1', '?type=cheer&scope=private']) {
    const body = await (await request('/api/feedback/public' + query)).json();
    assert.equal(body.total, 3);
    assert.ok(!JSON.stringify(body).includes('기존 비공개 글'));
  }
  db.exec('DELETE FROM feedback');
  const empty = await (await request('/api/feedback/public')).json();
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  db.close();
});

test('browser owner key isolates private posts, survives retries and never claims legacy posts', async () => {
  const { db, env, request, legacy } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const alice = 'a'.repeat(64), bob = 'b'.repeat(64);
  const post = (id, key, visibility = 'private') => request('/api/feedback', undefined, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Feedback-Owner': key },
    body: JSON.stringify({ id, type: 'request', message: '내 비공개 의견', visibility }),
  });
  const mine = key => request('/api/feedback/mine', undefined, { headers: key ? { 'X-Feedback-Owner': key } : {} });
  const id = crypto.randomUUID();
  assert.equal((await post(id, alice)).status, 201);
  assert.equal((await post(id, alice)).status, 201);
  assert.equal((await post(id, bob)).status, 201); // conflict cannot replace ownership
  assert.equal((await post(legacy, alice)).status, 201); // nor claim an old post
  assert.equal((await post(crypto.randomUUID(), 'invalid')).status, 400);
  assert.equal((await mine()).status, 401);
  assert.equal((await mine('invalid')).status, 401);
  const own = await (await mine(alice)).json();
  assert.deepEqual(own.items.map(row => row.id), [id]);
  assert.equal(own.items[0].visibility, 'private');
  assert.ok(!JSON.stringify(own).includes('owner_hash'));
  assert.ok(!JSON.stringify(own).includes(alice));
  assert.deepEqual((await (await mine(bob)).json()).items, []);
  assert.notEqual(db.prepare('SELECT owner_hash FROM feedback WHERE id=?').get(id).owner_hash, alice);
  assert.equal(db.prepare('SELECT owner_hash FROM feedback WHERE id=?').get(legacy).owner_hash, null);
  const publicRows = await (await request('/api/feedback/public', undefined, { headers: { 'X-Feedback-Owner': alice } })).json();
  assert.ok(publicRows.items.every(row => row.id !== id));
  const viaUrl = await request(`/api/feedback/mine?ownerToken=${alice}&visitorId=${id}`);
  assert.equal(viaUrl.status, 401);
  for (let i = 0; i < 21; i++) await post(crypto.randomUUID(), alice, 'public');
  const first = await (await mine(alice)).json();
  const second = await (await request('/api/feedback/mine?page=1', undefined, { headers: { 'X-Feedback-Owner': alice } })).json();
  assert.equal(first.items.length, 20); assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 2); assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, 22);
  const filtered = await (await request('/api/feedback/mine?type=error', undefined, { headers: { 'X-Feedback-Owner': alice } })).json();
  assert.deepEqual(filtered.items, []);
  const preflight = await request('/api/feedback/mine', undefined, { method: 'OPTIONS' });
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Feedback-Owner/);
  db.close();
});

test('reply email is returned only to authenticated admins, never public or owner lists', async () => {
  const { db, request, publicId, legacy } = setup();
  const secret = 'a'.repeat(64);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  db.prepare('UPDATE feedback SET email=?, owner_hash=?').run('reader@example.com', hash);
  const publicData = await (await request('/api/feedback/public')).json();
  assert.ok(publicData.items.length > 0);
  assert.ok(publicData.items.every(item => !Object.hasOwn(item, 'email')));
  const mineResponse = await request('/api/feedback/mine', undefined, { headers: { 'X-Feedback-Owner': secret } });
  assert.equal(mineResponse.status, 200);
  const mine = await mineResponse.json();
  assert.ok(mine.items.some(item => item.id === legacy));
  assert.ok(mine.items.every(item => !Object.hasOwn(item, 'email')));
  const admin = await (await request('/api/admin/feedback', await token())).json();
  assert.equal(admin.items.find(item => item.id === publicId).email, 'reader@example.com');
  assert.equal(admin.items.find(item => item.id === legacy).email, 'reader@example.com');
  db.close();
});

test('private posts have a thread only their author and the admin can read and write', async () => {
  const { db, env, request } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const admin = await token();
  const reader = await token({ email: 'reader@gmail.com' });
  const stranger = await token({ email: 'other@gmail.com', sub: 'someone-else' });
  const key = 'd'.repeat(64), otherKey = 'e'.repeat(64);
  const json = { 'Content-Type': 'application/json' };
  const anonymousPost = crypto.randomUUID(), signedPost = crypto.randomUUID();
  await request('/api/feedback', undefined, { method: 'POST', headers: { ...json, 'X-Feedback-Owner': key }, body: JSON.stringify({ id: anonymousPost, type: 'request', message: '익명 비공개', visibility: 'private' }) });
  await request('/api/feedback', reader, { method: 'POST', headers: json, body: JSON.stringify({ id: signedPost, type: 'request', message: '로그인 비공개', visibility: 'private' }) });
  const comment = (post, credential, headers = {}, message = '답변') => request(`/api/feedback/${post}/comments`, credential, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify({ id: crypto.randomUUID(), message }) });
  const read = (post, credential, headers = {}) => request(`/api/feedback/${post}/comments`, credential, { headers });

  assert.equal((await comment(anonymousPost, admin, {}, '관리자 답변')).status, 201);
  assert.equal((await comment(anonymousPost, undefined, { 'X-Feedback-Owner': key }, '작성자 답글')).status, 201);
  assert.equal((await comment(signedPost, admin, {}, '관리자 답변')).status, 201);
  assert.equal((await comment(signedPost, reader, {}, '작성자 답글')).status, 201);
  for (const [post, credential, headers] of [[anonymousPost, undefined, {}], [anonymousPost, undefined, { 'X-Feedback-Owner': otherKey }], [anonymousPost, stranger, {}], [signedPost, stranger, {}], [signedPost, undefined, { 'X-Feedback-Owner': key }]]) {
    assert.equal((await comment(post, credential, headers)).status, 404);
    assert.equal((await read(post, credential, headers)).status, 404);
  }
  const byOwner = await (await read(anonymousPost, undefined, { 'X-Feedback-Owner': key })).json();
  assert.deepEqual(byOwner.items.map(c => c.message).sort(), ['관리자 답변', '작성자 답글']);
  assert.ok(byOwner.items.some(c => c.is_admin === 1));
  const byReader = await (await read(signedPost, reader)).json();
  assert.equal(byReader.items.length, 2);
  assert.equal((await read(signedPost, admin)).status, 200);
  // Likes stay public-only, even for the author.
  assert.equal((await request(`/api/feedback/${signedPost}/likes`, reader, { method: 'PUT', headers: json, body: JSON.stringify({ visitorId: crypto.randomUUID() }) })).status, 404);
  const mine = await (await request('/api/feedback/mine', reader)).json();
  assert.equal(mine.items.find(i => i.id === signedPost).comment_count, 2);
  assert.ok(!JSON.stringify(await (await request('/api/feedback/public')).json()).includes('관리자 답변'));
  db.close();
});

test('authors edit and delete their own posts and comments; the admin can only delete others', async () => {
  const { db, env, request } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const admin = await token();
  const reader = await token({ email: 'reader@gmail.com', sub: 'reader' });
  const stranger = await token({ email: 'other@gmail.com', sub: 'stranger' });
  const key = 'f'.repeat(64), otherKey = '1'.repeat(64);
  const json = { 'Content-Type': 'application/json' };
  const owner = k => ({ 'X-Feedback-Owner': k });
  const create = async (credential, headers = {}, visibility = 'public') => {
    const id = crypto.randomUUID();
    assert.equal((await request('/api/feedback', credential, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify({ id, type: 'request', message: '원래 글', visibility }) })).status, 201);
    return id;
  };
  const patch = (path, credential, headers, body) => request(path, credential, { method: 'PATCH', headers: { ...json, ...headers }, body: JSON.stringify(body) });
  const remove = (path, credential, headers = {}) => request(path, credential, { method: 'DELETE', headers });

  const anonymous = await create(undefined, owner(key));
  const signed = await create(reader);
  // Only the author may edit; visibility cannot be changed through an edit.
  for (const [credential, headers] of [[undefined, {}], [undefined, owner(otherKey)], [stranger, {}], [admin, {}]]) {
    assert.equal((await patch(`/api/feedback/${anonymous}`, credential, headers, { message: '탈취' })).status, 404);
  }
  assert.equal((await patch(`/api/feedback/${anonymous}`, undefined, owner(key), { message: '고친 글', type: 'error', visibility: 'private' })).status, 200);
  assert.equal((await patch(`/api/feedback/${signed}`, reader, {}, { message: '   ' })).status, 400);
  assert.equal((await patch(`/api/feedback/${signed}`, reader, {}, { message: '다른 기기에서 고침' })).status, 200);
  const row = db.prepare('SELECT message, type, visibility, edited_at FROM feedback WHERE id = ?').get(anonymous);
  assert.deepEqual([row.message, row.type, row.visibility], ['고친 글', 'error', 'public']);
  assert.ok(row.edited_at);
  // The board marks only the requester's own posts, without exposing identifiers.
  const board = await (await request('/api/feedback/public', undefined, { headers: owner(key) })).json();
  assert.deepEqual(board.items.filter(i => i.mine === 1).map(i => i.id), [anonymous]);
  assert.equal(board.items.find(i => i.id === anonymous).edited_at, row.edited_at);
  const asReader = await (await request('/api/feedback/public', reader)).json();
  assert.deepEqual(asReader.items.filter(i => i.mine === 1).map(i => i.id), [signed]);
  assert.ok(!JSON.stringify(asReader).includes('"reader"'));

  // Comments: anonymous comment owned via the browser key.
  const commentId = crypto.randomUUID();
  await request(`/api/feedback/${signed}/comments`, undefined, { method: 'POST', headers: { ...json, ...owner(otherKey) }, body: JSON.stringify({ id: commentId, message: '댓글' }) });
  const commentPath = `/api/feedback/${signed}/comments/${commentId}`;
  assert.equal((await patch(commentPath, reader, {}, { message: '남의 댓글 수정' })).status, 404);
  assert.equal((await patch(commentPath, undefined, owner(otherKey), { message: 'x'.repeat(1001) })).status, 400);
  assert.equal((await patch(commentPath, undefined, owner(otherKey), { message: '고친 댓글' })).status, 200);
  const thread = await (await request(`/api/feedback/${signed}/comments`, undefined, { headers: owner(otherKey) })).json();
  assert.equal(thread.items[0].message, '고친 댓글');
  assert.equal(thread.items[0].mine, 1);
  assert.ok(thread.items[0].edited_at);
  assert.equal((await (await request(`/api/feedback/${signed}/comments`)).json()).items[0].mine, 0);
  assert.equal((await remove(commentPath, stranger)).status, 404);
  assert.equal((await remove(commentPath, admin)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feedback_comments WHERE id = ?').get(commentId).n, 0);
  // A comment cannot be addressed through another post.
  const otherComment = crypto.randomUUID();
  await request(`/api/feedback/${signed}/comments`, undefined, { method: 'POST', headers: { ...json, ...owner(key) }, body: JSON.stringify({ id: otherComment, message: '댓글' }) });
  assert.equal((await remove(`/api/feedback/${anonymous}/comments/${otherComment}`, undefined, owner(key))).status, 404);

  // Deleting a post removes its thread and likes; strangers cannot, the author and the admin can.
  await request(`/api/feedback/${signed}/likes`, undefined, { method: 'PUT', headers: json, body: JSON.stringify({ visitorId: crypto.randomUUID() }) });
  assert.equal((await remove(`/api/feedback/${signed}`, stranger)).status, 404);
  assert.equal((await remove(`/api/feedback/${signed}`, undefined, owner(otherKey))).status, 404);
  assert.equal((await remove(`/api/feedback/${signed}`, reader)).status, 200);
  for (const table of ['feedback', 'feedback_comments', 'feedback_likes']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'feedback' ? 'id' : 'feedback_id'} = ?`).get(signed).n, 0);
  }
  assert.equal((await remove(`/api/feedback/${anonymous}`, admin)).status, 200);
  assert.equal((await remove(`/api/feedback/${anonymous}`, admin)).status, 404);
  assert.equal((await remove(`/api/feedback/${crypto.randomUUID()}`, 'forged')).status, 401);
  const preflight = await request(`/api/feedback/${anonymous}`, undefined, { method: 'OPTIONS' });
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /PATCH/);
  db.close();
});

test('private thread comments stay unreachable for edits by outsiders', async () => {
  const { db, env, request } = setup();
  env.SUBMISSIONS = env.TOTAL_SUBMISSIONS = { limit: async () => ({ success: true }) };
  const admin = await token();
  const stranger = await token({ email: 'other@gmail.com', sub: 'stranger' });
  const json = { 'Content-Type': 'application/json' };
  const post = crypto.randomUUID(), reply = crypto.randomUUID();
  await request('/api/feedback', undefined, { method: 'POST', headers: { ...json, 'X-Feedback-Owner': '2'.repeat(64) }, body: JSON.stringify({ id: post, type: 'request', message: '비공개', visibility: 'private' }) });
  await request(`/api/feedback/${post}/comments`, admin, { method: 'POST', headers: json, body: JSON.stringify({ id: reply, message: '관리자 답변' }) });
  assert.equal((await request(`/api/feedback/${post}/comments/${reply}`, stranger, { method: 'DELETE' })).status, 404);
  assert.equal((await request(`/api/feedback/${post}/comments/${reply}`, admin, { method: 'PATCH', headers: json, body: JSON.stringify({ message: '수정한 답변' }) })).status, 200);
  assert.equal(db.prepare('SELECT message FROM feedback_comments WHERE id = ?').get(reply).message, '수정한 답변');
  db.close();
});
