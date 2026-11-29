import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../index.js';

const origin = 'https://books.euiyun.com';
const payload = () => ({ id: crypto.randomUUID(), type: 'cheer', message: '좋은 책 감사합니다!', nickname: '' });
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_feedback.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0002_visibility.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0003_reactions.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0004_admin_authors.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0005_feedback_owner.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0006_feedback_email.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0007_google_authors.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0008_edit_delete.sql', import.meta.url), 'utf8'));
  const env = {
    ALLOWED_ORIGINS: origin,
    SUBMISSIONS: { limit: async () => ({ success: true }) },
    TOTAL_SUBMISSIONS: { limit: async () => ({ success: true }) },
    DB: { prepare: sql => ({ bind: (...args) => ({ run: async () => db.prepare(sql).run(...args) }) }) },
  };
  const post = (body, headers = {}, path = '/api/feedback') => worker.fetch(new Request(`https://test.example${path}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  }), env);
  return { db, env, post };
}

test('all three types store correctly; retries do not duplicate a message', async () => {
  const { db, post } = setup();
  for (const type of ['error', 'request', 'cheer']) {
    const data = { ...payload(), type, nickname: "독자'); DROP TABLE feedback;--" };
    assert.equal((await post(data)).status, 201);
    assert.equal((await post(data)).status, 201);
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM feedback').get().count, 3);
  assert.equal(db.prepare('SELECT message FROM feedback LIMIT 1').get().message, '좋은 책 감사합니다!');
  db.close();
});

test('invalid fields, book references, page URLs and honeypot are rejected', async () => {
  const { db, post } = setup();
  const variants = [
    { type: 'admin' }, { visibility: 'any' }, { id: 'invalid' }, { message: '  ' }, { message: 'x'.repeat(3001) },
    { nickname: 'x'.repeat(41) }, { message: 123 }, { bookId: 'unknown' },
    { pageUrl: 'https://semi.euiyun.com/memory/' },
    { bookId: 'memorybook', pageUrl: 'https://evil.example/' },
    { bookId: 'memorybook', pageUrl: 'https://user:pass@semi.euiyun.com/memory/' },
    { website: 'spam.example' },
  ];
  for (const variant of variants) assert.equal((await post({ ...payload(), ...variant })).status, 400);
  assert.equal((await post({ ...payload(), bookId: 'memorybook', pageUrl: 'https://semi.euiyun.com/memory/chapters/hbm.html#sim-h3' })).status, 201);
  assert.equal(db.prepare('SELECT count(*) AS count FROM feedback').get().count, 1);
  db.close();
});

test('books under a shared host only accept pages inside their own path', async () => {
  const { db, post } = setup();
  for (const pageUrl of ['https://art.euiyun.com/', 'https://art.euiyun.com/composition/chapters/balance.html', 'https://art.euiyun.com/colorful/']) {
    assert.equal((await post({ ...payload(), bookId: 'artbook-color', pageUrl })).status, 400);
  }
  assert.equal((await post({ ...payload(), bookId: 'artbook-color', pageUrl: 'https://art.euiyun.com/color/chapters/overview.html#sim-map' })).status, 201);
  // Composition is now published and accepts feedback, including without a page URL.
  assert.equal((await post({ ...payload(), bookId: 'artbook-composition' })).status, 201);
  assert.equal(db.prepare('SELECT count(*) AS count FROM feedback').get().count, 2);
  db.close();
});

test('origin, content-type, method, route and body size boundaries', async () => {
  const { db, env, post } = setup();
  assert.equal((await post(payload(), { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(payload(), { Origin: '' })).status, 403);
  assert.equal((await post(payload(), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(payload(), {}, '/other')).status, 404);
  assert.equal((await post({ ...payload(), message: 'x'.repeat(20000) })).status, 413);
  const malformed = await worker.fetch(new Request('https://test.example/api/feedback', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{' }), env);
  assert.equal(malformed.status, 400);
  const get = await worker.fetch(new Request('https://test.example/api/feedback', { headers: { Origin: origin } }), env);
  assert.equal(get.status, 405);
  const options = await worker.fetch(new Request('https://test.example/api/feedback', { method: 'OPTIONS', headers: { Origin: origin } }), env);
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal(get.headers.get('Cache-Control'), 'no-store');
  db.close();
});

test('rate limiting and database failure never report successful receipt', async () => {
  const { db, env, post } = setup();
  env.SUBMISSIONS.limit = async () => ({ success: false });
  const limited = await post(payload());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '60');
  env.SUBMISSIONS.limit = async () => ({ success: true });
  env.DB.prepare = () => { throw new Error('private database detail'); };
  const failed = await post(payload());
  assert.equal(failed.status, 503);
  assert.ok(!(await failed.text()).includes('private database detail'));
  assert.equal(db.prepare('SELECT count(*) AS count FROM feedback').get().count, 0);
  db.close();
});

test('science courses accept feedback with their own path context', async () => {
  const { db, post } = setup();
  for (const bookId of ['general-chemistry', 'general-physics']) {
    assert.equal((await post({ ...payload(), bookId, pageUrl: `https://science.euiyun.com/${bookId}/chapters/overview.html` })).status, 201);
    assert.equal((await post({ ...payload(), bookId, pageUrl: 'https://science.euiyun.com/other/chapters/overview.html' })).status, 400);
  }
  assert.equal((await post({ ...payload(), bookId: 'science', pageUrl: 'https://science.euiyun.com/' })).status, 201);
  db.close();
});

test('optional email is trimmed and saved, invalid addresses are rejected', async () => {
  const { db, post } = setup();
  for (const email of [null, 42, 'reader', 'a@@example.com', 'a b@example.com', 'a@example.com\r\nBcc:x@y.com', 'a'.repeat(243) + '@example.com']) {
    assert.equal((await post({ ...payload(), email })).status, 400, String(email));
  }
  for (const email of ['', '   ', ' reader+books@example.com ']) {
    const data = { ...payload(), email };
    assert.equal((await post(data)).status, 201);
    assert.equal(db.prepare('SELECT email FROM feedback WHERE id=?').get(data.id).email, email.trim());
  }
  db.close();
});

test('a new reader post emails the admin once, with the reader as reply-to; bursts and failures never block posting', async () => {
  const { db, env, post } = setup();
  env.DB = { prepare: sql => ({ bind: (...args) => ({
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  }) }) };
  const sent = [];
  env.NOTIFY_FROM = 'noreply@books.euiyun.com';
  env.EMAIL = { send: async mail => { sent.push(mail); } };
  const data = { ...payload(), type: 'error', nickname: '독자<b>', email: 'reader@example.com', message: '3장 그림이\n<script>깨져요</script>', visibility: 'private' };
  assert.equal((await post(data)).status, 201);
  assert.equal((await post(data)).status, 201); // retry: no second email
  assert.equal(sent.length, 1);
  const [mail] = sent;
  assert.equal(mail.to, 'geniuskey@gmail.com');
  assert.equal(mail.replyTo, 'reader@example.com');
  assert.equal(mail.from.email, 'noreply@books.euiyun.com');
  assert.match(mail.subject, /^\[Books\] 새 오류 제보: 3장 그림이 <script>/);
  assert.ok(mail.text.includes('비공개') && mail.text.includes('독자<b>'));
  assert.ok(mail.html.includes('&lt;script&gt;') && !mail.html.includes('<script>') && mail.html.includes('독자&lt;b&gt;'));
  // No reader email: no reply-to.
  await post({ ...payload(), message: '익명 응원' });
  assert.equal(Object.hasOwn(sent.at(-1), 'replyTo'), false);
  // A burst of posts stops notifying but keeps storing.
  for (let i = 0; i < 12; i++) assert.equal((await post({ ...payload(), message: `도배 ${i}` })).status, 201);
  assert.ok(sent.length <= 11);
  // A failed send never fails the post.
  db.exec('DELETE FROM feedback');
  env.EMAIL = { send: async () => { throw Object.assign(new Error('x'), { code: 'E_DAILY_LIMIT_EXCEEDED' }); } };
  const { mock } = await import('node:test');
  const warn = mock.method(console, 'warn', () => {});
  assert.equal((await post({ ...payload(), email: 'reader@example.com' })).status, 201);
  assert.ok(!JSON.stringify(warn.mock.calls).includes('reader@example.com'));
  warn.mock.restore();
  db.close();
});
