/* 로드맵: 남은 책이 있으면 진행률과 단계별 목록, 그 아래 월별 출간 기록 */
EB.start("roadmap", (d) => {
  "use strict";
  const { $, esc } = EB;
  const c = EB.counts(d.books);
  const upcoming = c.total - c.published;
  const plans = [c.writing && `${c.writing}권을 쓰고 있습니다`, c.planned && `${c.planned}권을 준비하고 있습니다`].filter(Boolean);
  $("#rm-status").textContent = `지금까지 ${c.published}권이 나왔습니다. ${upcoming ? `${plans.join(". ")}.` : "집필 중이거나 예정된 책은 아직 없습니다."}`;
  $("#rm-progress").hidden = !upcoming;

  $("#rm-total").innerHTML = `<div class="rm-big"><b>${c.published}</b><span>/ ${c.total}권 출간</span></div>
    ${EB.progress(d.books)}
    <div class="rm-legend"><span><i class="pub"></i>출간 ${c.published}</span><span><i class="wri"></i>집필 중 ${c.writing}</span><span><i class="pla"></i>집필 예정 ${c.planned}</span></div>`;

  // 분야별 진행률
  const fb = $("#rm-fields");
  d.wings.forEach((w) => {
    const h = document.createElement("h3");
    h.className = "rm-wing";
    h.textContent = w.name;
    fb.appendChild(h);
    d.fields.filter((f) => f.wing === w.id && f.books.length).forEach((f) => {
      const k = EB.counts(f.books);
      const row = document.createElement("a");
      row.className = "rm-field";
      row.href = EB.fieldUrl(f.id);
      EB.tint(row, f);
      row.innerHTML = `<span class="nm"><i></i>${esc(f.name)}</span>${EB.progress(f.books)}<span class="ct">${k.published} / ${k.total}</span>`;
      fb.appendChild(row);
    });
  });

  // 단계별 목록
  const pb = $("#rm-phases");
  const row = (b) => {
    const r = document.createElement("div");
    r.className = "rm-row " + b.status;
    r.id = "card-" + b.id;
    EB.tint(r, b);
    const ideas = (b.ideas || []).map((i) => `<li>${esc(i)}</li>`).join("");
    r.innerHTML = `<span class="sq">${esc(b.code)}</span>
      <div class="rm-main">
        <div class="rm-title"><b>${esc(b.subtitle)}</b><small>${esc(b.title)}</small><span class="badge st-${b.status}">${esc(EB.status(b))}</span></div>
        <p>${esc(b.description)}</p>
        ${ideas ? `<ul class="rm-ideas">${ideas}</ul>` : ""}
      </div>
      <a class="rm-field-tag" href="${EB.fieldUrl(b.field)}">${esc(b.fieldObj.name)}</a>`;
    return r;
  };
  d.phases.forEach((p) => {
    const list = d.books.filter((b) => !EB.isPublished(b) && b.phase === p.id)
      .sort((a, b) => (a.status === "writing" ? -1 : 0) - (b.status === "writing" ? -1 : 0));
    if (!list.length) return;
    const sec = document.createElement("section");
    sec.className = "rm-phase";
    sec.innerHTML = `<div class="rm-phase-head"><span class="ph">PHASE ${p.id}</span><h2>${esc(p.name)} <small>${list.length}권</small></h2><p>${esc(p.desc)}</p></div>`;
    const body = document.createElement("div");
    body.className = "rm-list";
    list.forEach((b) => body.appendChild(row(b)));
    sec.appendChild(body);
    pb.appendChild(sec);
  });
  // 월별 출간 기록. 날짜가 없는 책은 이 사이트를 열 때 이미 있던 책이다.
  const done = d.books.filter(EB.isPublished);
  $("#rm-count").textContent = `${done.length}권`;
  const months = new Map();
  done.filter((b) => b.publishedAt).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).forEach((b) => {
    const [year, month] = b.publishedAt.split("-").map(Number);
    const name = `${year}년 ${month}월`;
    months.set(name, [...(months.get(name) || []), b]);
  });
  const early = done.filter((b) => !b.publishedAt);
  if (early.length) months.set("사이트를 열 때 있던 책", early);
  // 책등에는 한글 제목과 시리즈 이름(ArtBook 타이포그래피 → ArtBook)을 적고, 둘이 같으면 한 번만 적는다.
  const spine = (b) => {
    const title = EB.coverTitle(b), series = b.title.replace(/^(\w+Book) .*/, "$1");
    return `<span class="spine"><b>${esc(title)}</b>${series === title ? "" : ` <small>${esc(series)}</small>`}</span>`;
  };
  const release = (b) => `<li><a href="${esc(b.url)}" style="--book-color:${esc(b.color)}">${b.publishedAt ? `<time datetime="${esc(b.publishedAt)}">${Number(b.publishedAt.slice(8))}일</time>` : ""}${spine(b)}</a></li>`;
  $("#rm-releases").innerHTML = [...months].map(([name, books], at) => `<details class="rm-month"${at < 2 ? " open" : ""}><summary><b>${esc(name)}</b> <small>${books.length}권</small></summary><ul>${books.map(release).join("")}</ul></details>`).join("");

  if (location.hash) { const t = document.getElementById(location.hash.slice(1)); if (t) { t.scrollIntoView(); t.classList.add("flash"); } }
});
