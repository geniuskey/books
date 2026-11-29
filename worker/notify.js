import { ADMIN_EMAIL } from './auth.js';

// Email the post's author when the admin replies. Only the address the author left on the post is used.
const SITE = 'https://books.euiyun.com/feedback/?view=mine';
const escape = text => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const excerpt = (text, size) => (text.length > size ? text.slice(0, size) + '…' : text);

export function replyEmail({ to, post, reply }) {
  const original = excerpt(post, 300);
  const text = `남기신 의견에 Books 관리자가 답글을 달았습니다.\n\n[남기신 글]\n${original}\n\n[관리자 답글]\n${reply}\n\n전체 대화는 글을 쓴 브라우저나 로그인한 Google 계정의 ‘내 글’에서 볼 수 있습니다.\n${SITE}\n\n이 메일은 글을 쓸 때 남기신 주소로 한 번 보내는 알림입니다.`;
  const html = `<p>남기신 의견에 Books 관리자가 답글을 달았습니다.</p>
<p style="color:#666;margin:16px 0 4px">남기신 글</p><blockquote style="margin:0;padding:8px 12px;border-left:3px solid #ccc;white-space:pre-wrap">${escape(original)}</blockquote>
<p style="color:#666;margin:16px 0 4px">관리자 답글</p><blockquote style="margin:0;padding:8px 12px;border-left:3px solid #b5562f;white-space:pre-wrap">${escape(reply)}</blockquote>
<p style="margin-top:16px">전체 대화는 글을 쓴 브라우저나 로그인한 Google 계정의 <a href="${SITE}">‘내 글’</a>에서 볼 수 있습니다.</p>
<p style="color:#888;font-size:12px">이 메일은 글을 쓸 때 남기신 주소로 한 번 보내는 알림입니다.</p>`;
  return { to, subject: '[Books] 남기신 의견에 답글이 달렸습니다', text, html };
}

export async function notifyAuthorOfReply(env, { email, post, reply }) {
  if (!env.EMAIL || !env.NOTIFY_FROM || !email) return;
  try {
    await env.EMAIL.send({ from: { email: env.NOTIFY_FROM, name: 'Books' }, ...replyEmail({ to: email, post, reply }) });
  } catch (error) {
    // Never log the address or message; the error code is enough to diagnose setup problems.
    console.warn('reply notification failed', error?.code || error?.name);
  }
}

const TYPE_LABELS = { error: '오류 제보', request: '의견·건의', cheer: '저자 응원' };
const BURST_WINDOW_MS = 10 * 60 * 1000;
const BURST_LIMIT = 10;

export function newPostEmail({ id, type, nickname, message, visibility, bookTitle, pageUrl, email, signedIn }) {
  const label = TYPE_LABELS[type] || '의견';
  const author = `${nickname || '익명'}${signedIn ? ' (Google 로그인)' : ''}`;
  const where = [bookTitle || '시리즈 전체', pageUrl].filter(Boolean).join(' · ');
  const admin = 'https://books.euiyun.com/admin/';
  const facts = [['종류', label], ['공개', visibility === 'public' ? '공개' : '비공개'], ['작성자', author], ['책', where], ['답장 이메일', email || '없음']];
  const text = `${facts.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${message}\n\n관리 페이지: ${admin}\n글 ID: ${id}${email ? '\n\n이 메일에 답장하면 작성자에게 바로 갑니다.' : ''}`;
  const html = `<table style="border-collapse:collapse;font-size:14px">${facts.map(([k, v]) => `<tr><td style="padding:2px 12px 2px 0;color:#666">${k}</td><td>${escape(v)}</td></tr>`).join('')}</table>
<blockquote style="margin:16px 0;padding:8px 12px;border-left:3px solid #b5562f;white-space:pre-wrap">${escape(message)}</blockquote>
<p><a href="${admin}">관리 페이지에서 보기</a>${email ? ' · 이 메일에 답장하면 작성자에게 바로 갑니다.' : ''}</p>`;
  return { to: ADMIN_EMAIL, subject: `[Books] 새 ${label}: ${excerpt(message.replace(/\s+/g, ' '), 40)}`, text, html, ...(email ? { replyTo: email } : {}) };
}

// New reader posts. A burst guard keeps a flood of submissions from flooding the inbox and the send quota.
export async function notifyAdminOfPost(env, post) {
  if (!env.EMAIL || !env.NOTIFY_FROM) return;
  try {
    const since = new Date(Date.now() - BURST_WINDOW_MS).toISOString();
    const { results } = await env.DB.prepare('SELECT COUNT(*) AS n FROM feedback WHERE created_at > ? AND is_admin = 0').bind(since).all();
    if (results[0].n > BURST_LIMIT) { console.warn('new post notification skipped: burst'); return; }
    await env.EMAIL.send({ from: { email: env.NOTIFY_FROM, name: 'Books 독자 의견' }, ...newPostEmail(post) });
  } catch (error) {
    console.warn('new post notification failed', error?.code || error?.name);
  }
}
