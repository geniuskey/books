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
