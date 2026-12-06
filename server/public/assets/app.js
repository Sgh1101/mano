// Sonbal owner console. Plain DOM code: every piece of text that came from the phone
// (app names, button labels) is untrusted and only ever set through textContent.
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  let state = null;
  let selectedDeviceId = localStorage.getItem("mano.selectedDevice") || "";
  let aiScope = localStorage.getItem("mano.aiScope") || "device"; // "device" | "account"
  const liveCards = new Map(); // deviceId -> { root, pill, nameEl, subEl, wrap, img, info, size }
  const busyDevices = new Set();
  let liveTimer = null;
  let pairTimer = null;

  function devicesList() {
    return (state && Array.isArray(state.devices) ? state.devices : []);
  }

  function currentDevice() {
    const list = devicesList();
    if (!list.length) return null;
    const found = list.find((d) => d.id === selectedDeviceId);
    if (found) return found;
    const picked = list.find((d) => d.online) || list[0];
    selectedDeviceId = picked.id;
    return picked;
  }

  function activeAgent() {
    const dev = currentDevice();
    if (aiScope === "device" && dev && dev.agent) return { scope: "device", dev, agent: dev.agent };
    return { scope: "account", dev: null, agent: state.agent };
  }

  function selectDevice(id) {
    selectedDeviceId = id;
    try { localStorage.setItem("mano.selectedDevice", id); } catch {}
    if (state) {
      renderPhoneBar();
      renderStatus();
      renderPairing();
      renderAgent();
      if (location.hash === "#screen") {
        const card = liveCards.get(id);
        if (card) card.root.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  }

  // ------------------------------------------------------------ helpers

  async function api(path, body) {
    const opts = { credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/json";
      opts.headers["X-Sonbal"] = "1";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch("/owner/api/" + path, opts);
    if (res.status === 401) {
      location.href = "/login";
      throw new Error("login required");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !data.error) data.error = "HTTP " + res.status;
    return data;
  }

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return e;
  }

  function toast(msg) {
    const t = el("div", { class: "toast", text: msg });
    document.body.append(t);
    setTimeout(() => t.remove(), 2600);
  }

  function ago(ts) {
    if (!ts) return "없음";
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 10) return "방금";
    if (s < 60) return s + "초 전";
    if (s < 3600) return Math.round(s / 60) + "분 전";
    if (s < 86400) return Math.round(s / 3600) + "시간 전";
    return Math.round(s / 86400) + "일 전";
  }

  function left(ts) {
    const s = Math.max(0, Math.round((ts - Date.now()) / 1000));
    const m = Math.floor(s / 60);
    return m + ":" + String(s % 60).padStart(2, "0");
  }

  const CATEGORY = {
    payment: "결제",
    identity: "본인인증",
    sensitive_app: "금융·인증 앱",
    destructive: "탈퇴·해지",
    custom: "내 규칙",
    question: "AI 질문",
  };
  // What approving means, per category: shown next to the evidence so the decision is informed.
  const RISK = {
    payment: "승인하면 실제로 결제·주문이 진행돼요. 금액과 상품을 꼭 확인하세요.",
    identity: "본인인증이 진행돼요. 내가 시작한 일이 맞는지 확인하세요.",
    sensitive_app: "금융·인증 앱 안의 동작이에요. 내가 원한 일인지 확인하세요.",
    destructive: "탈퇴·해지·초기화는 되돌리기 어려워요.",
    custom: "내가 정한 규칙에 걸린 버튼이에요.",
  };
  const STATUS = {
    pending: ["대기 중", "warn"],
    approved: ["승인됨 · 실행 중", "ok"],
    done: ["승인 · 완료", "ok"],
    denied: ["거절함", "bad"],
    failed: ["실패", "bad"],
    expired: ["시간 초과", ""],
    answered: ["답변함", "ok"],
  };

  // ------------------------------------------------------------ rendering

  function renderPhoneBar() {
    const bar = $("phoneBar");
    const list = devicesList();
    bar.replaceChildren();
    if (list.length < 2) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const cur = currentDevice();
    for (const d of list) {
      bar.append(
        el(
          "button",
          { type: "button", class: "phone-chip" + (cur && cur.id === d.id ? " active" : ""), onclick: () => selectDevice(d.id) },
          el("span", { class: "dot" + (d.online ? " ok" : "") }),
          d.name || "공기계",
        ),
      );
    }
  }

  function renderStatus() {
    const s = state;
    const list = devicesList();
    const dev = currentDevice();
    const grid = $("statusGrid");
    grid.replaceChildren();
    const top = $("topStatus");
    const onlineCount = list.filter((d) => d.online).length;
    const devPaused = dev ? (dev.paused.owner || dev.paused.global || dev.paused.phone) : s.paused.owner;

    let pillText, pillClass;
    if (!list.length) [pillText, pillClass] = ["폰 미연결", "bad"];
    else if (list.length > 1) [pillText, pillClass] = [onlineCount + "/" + list.length + "대 온라인", onlineCount ? "ok" : "bad"];
    else if (!dev.online) [pillText, pillClass] = ["폰 오프라인", "bad"];
    else if (devPaused) [pillText, pillClass] = ["일시정지", "warn"];
    else [pillText, pillClass] = ["연결됨", "ok"];
    top.className = "pill " + pillClass;
    top.replaceChildren(el("span", { class: "dot" }), pillText);

    const pending = (s.requests || []).filter((r) => r.status === "pending").length;
    let heroTitle, heroSub, heroTone;
    if (!dev) [heroTitle, heroSub, heroTone] = ["공기계를 연결해 주세요", "아래 시작하기를 따라 하면 3분이면 끝나요", "bad"];
    else if (!dev.online) [heroTitle, heroSub, heroTone] = ["공기계가 오프라인이에요", "마지막 연결 " + ago(dev.lastSeen) + " · 전원과 와이파이를 확인해 주세요", "bad"];
    else if (devPaused) [heroTitle, heroSub, heroTone] = ["AI가 쉬고 있어요", "일시정지 중에는 AI의 모든 명령을 거절해요", "warn"];
    else if (pending) [heroTitle, heroSub, heroTone] = ["승인을 기다리고 있어요", "확인할 요청 " + pending + "건이 있어요", "warn"];
    else [heroTitle, heroSub, heroTone] = ["AI가 일할 준비가 됐어요", "결제·본인인증 직전에는 꼭 멈추고 물어볼게요", "ok"];
    $("hero").className = "hero " + heroTone;
    const model = dev ? [((dev.info || {}).manufacturer || ""), ((dev.info || {}).model || "")].join(" ").trim() : "";
    $("heroKicker").textContent = dev ? (dev.name + (model && model !== dev.name ? " · " + model : "")) : "공기계 없음";
    $("screenTitle").textContent = list.length > 1 ? "화면 (" + list.length + "대)" : "화면";
    $("btnRefreshAll").lastChild.textContent = list.length > 1 ? "모든 화면 보기" : "화면 보기";
    const badge = $("tabBadge");
    badge.textContent = String(pending);
    badge.classList.toggle("hidden", !pending);
    $("heroTitle").textContent = heroTitle;
    $("heroSub").textContent = heroSub;

    const stat = (label, value) => grid.append(el("div", { class: "stat" }, el("span", { text: label }), el("b", { text: value })));
    if (dev) {
      const ph = dev.phone || {};
      stat("연결", dev.online ? "온라인" : ago(dev.lastSeen));
      if (typeof ph.battery === "number") stat("배터리", ph.battery + "%" + (ph.charging ? " ⚡" : ""));
      if (ph.app) stat("지금 화면", ph.app.label || ph.app.pkg || "-");
    }
    $("pauseLabel").textContent = dev && list.length > 1 ? dev.name + " AI 일시정지" : "AI 일시정지";
    $("pauseToggle").checked = dev ? !!(dev.paused.owner || dev.paused.global) : !!s.paused.owner;
    const note = $("pauseNote");
    if (dev && dev.paused.phone) {
      note.textContent = "공기계에서 직접 일시정지했어요. 공기계의 마노 알림에서 '재개'를 누르면 풀려요.";
      note.classList.remove("hidden");
    } else note.classList.add("hidden");

    renderSetup();
  }

  // First-run setup as a short checklist (one clear next step at a time).
  function renderSetup() {
    const s = state;
    const steps = [
      { done: devicesList().length > 0, title: "공기계 연결", sub: "QR을 만들어 공기계로 찍어요", go: "connect", anchor: "pairCard" },
      { done: (s.logs || []).some((l) => l.origin === "agent"), title: "AI 연결", sub: "그록·피클·Claude 중 하나에 연결해요", go: "connect", anchor: "aiCard" },
      { done: s.push.subscriptions.length > 0 || !!s.ntfy.topic, title: "승인 알림 켜기", sub: "내 폰으로 승인 요청을 받아요", go: "settings", anchor: "notifyCard" },
    ];
    const left = steps.filter((x) => !x.done).length;
    $("onboarding").classList.toggle("hidden", left === 0);
    $("setupCount").textContent = left ? (3 - left) + "/3" : "";
    const box = $("setupSteps");
    box.replaceChildren();
    let nextMarked = false;
    for (const [i, st] of steps.entries()) {
      const isNext = !st.done && !nextMarked;
      if (isNext) nextMarked = true;
      const mark = el("span", { class: "step-mark" + (st.done ? " done" : isNext ? " next" : "") });
      if (st.done) mark.append(svgIcon("i-check"));
      else mark.textContent = String(i + 1);
      box.append(
        el(
          "a",
          { class: "cell link-cell" + (st.done ? " is-done" : ""), href: "#" + st.go, onclick: () => setTimeout(() => $(st.anchor)?.scrollIntoView({ block: "start" }), 50) },
          mark,
          el("span", { class: "cell-text" }, el("b", { text: st.title }), el("span", { text: st.done ? "완료" : st.sub })),
          svgIcon("i-chev", "chev"),
        ),
      );
    }
  }

  function svgIcon(id, cls) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    if (cls) svg.setAttribute("class", cls);
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.append(use);
    return svg;
  }

  // Bottom tabs: #home, #screen, #connect, #settings (approval links #req-… open home).
  const TABS = ["home", "screen", "connect", "settings"];
  function showTab() {
    const h = location.hash.slice(1);
    const tab = TABS.includes(h) ? h : "home";
    document.querySelectorAll("section.tab").forEach((sec) => sec.classList.toggle("hidden", sec.dataset.tab !== tab));
    document.querySelectorAll(".tabbar a").forEach((a) => a.classList.toggle("active", a.dataset.go === tab));
    const main = document.querySelector("main");
    if (main) main.classList.toggle("wide", tab === "screen" && devicesList().length > 1);
    if (TABS.includes(h)) window.scrollTo(0, 0);
    if (tab === "screen") refreshAllScreens(true);
  }
  window.addEventListener("hashchange", showTab);

  function renderRequests() {
    const box = $("requests");
    box.replaceChildren();
    const reqs = state.requests || [];
    if (!reqs.length) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", "#i-inbox");
      svg.append(use);
      box.append(el("div", { class: "group empty" }, svg, "승인할 일이 없어요", el("span", { text: "AI가 결제·본인인증 직전에 멈추면 여기에 떠요." })));
      return;
    }
    const pendingReqs = reqs.filter((r) => r.status === "pending");
    const past = reqs.filter((r) => r.status !== "pending").slice(0, 10);
    for (const r of pendingReqs) box.append(renderRequest(r));
    if (!pendingReqs.length) box.append(el("div", { class: "group empty small" }, "지금 승인할 일은 없어요"));
    if (past.length) {
      const d = el("details", { class: "group disclosure past" });
      d.append(el("summary", {}, el("span", { class: "cell-text" }, el("b", { text: "지난 요청 " + past.length + "건" })), svgIcon("i-chev", "chev")));
      const inner = el("div", { class: "disclosure-body" });
      for (const r of past) inner.append(renderRequest(r));
      d.append(inner);
      if (box.dataset.pastOpen === "1") d.open = true;
      d.addEventListener("toggle", () => (box.dataset.pastOpen = d.open ? "1" : ""));
      box.append(d);
    }
    const hash = location.hash;
    if (hash.startsWith("#req-")) {
      const target = document.getElementById(hash.slice(1));
      if (target && !target.dataset.scrolled) {
        target.dataset.scrolled = "1";
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }
  }

  function renderRequest(r) {
    const pending = r.status === "pending";
    const [statusText, statusClass] = STATUS[r.status] || [r.status, ""];
    const card = el("div", { class: "req" + (pending ? "" : " done"), id: "req-" + r.id });
    const cat = CATEGORY[r.kind === "question" ? "question" : r.category] || r.category || "요청";
    card.append(
      el(
        "div",
        { class: "req-top" },
        el("span", { class: "pill " + (pending ? "warn" : ""), text: cat }),
        el("span", { class: "muted", text: pending ? "남은 시간 " + left(r.expires) : statusText + " · " + ago(r.created) }),
      ),
    );
    card.append(el("h3", { text: r.title }));
    const facts = el("dl", { class: "facts" });
    const fact = (k, v) => v && facts.append(el("dt", { text: k }), el("dd", { text: v }));
    if (r.deviceName && devicesList().length > 1) fact("공기계", r.deviceName);
    if (r.kind === "question") fact("질문", r.detail || r.title);
    else {
      fact("앱", r.app);
      fact("이유", r.detail && r.detail !== r.title ? r.detail : "");
      if (pending) fact("주의", RISK[r.category] || "승인하면 공기계가 바로 이 버튼을 눌러요");
    }
    if (r.answer) fact("내 답", r.answer);
    if (r.result) fact("결과", r.result);
    if (facts.childElementCount) card.append(facts);
    if (r.hasShot) {
      card.append(
        el(
          "figure",
          { class: "evidence" },
          el("img", { class: "shot", src: "/owner/api/requests/" + r.id + "/shot", alt: "요청 당시 화면", loading: "lazy" }),
          pending ? el("figcaption", { text: "빨간 상자가 AI가 누르려는 곳이에요" }) : null,
        ),
      );
    }

    if (pending && r.kind === "action") {
      card.append(
        el(
          "div",
          { class: "actions" },
          el("button", { class: "secondary", text: "거절", onclick: () => decide(r.id, "deny") }),
          el("button", { class: "primary", text: "승인", onclick: () => decide(r.id, "approve") }),
          el("button", {
            class: "text-btn",
            text: "AI 대신 직접 할게요",
            onclick: () => {
              const targetId = r.deviceId || currentDevice()?.id;
              if (targetId) selectDevice(targetId);
              decide(r.id, "deny", "", true);
              location.hash = "#screen";
              if (targetId) {
                refreshScreen(targetId);
                setTimeout(() => liveCards.get(targetId)?.root.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
              }
            },
          }),
        ),
      );
    } else if (pending && r.kind === "question") {
      const input = el("input", { type: "text", placeholder: "답변 입력 (예: 인증번호)", autocomplete: "off" });
      const opts = el("div", { class: "actions" });
      for (const o of r.options || []) opts.append(el("button", { text: o, onclick: () => decide(r.id, "answer", o) }));
      card.append(
        opts,
        el(
          "div",
          { class: "row mt" },
          input,
          el("button", { class: "primary", text: "보내기", onclick: () => decide(r.id, "answer", input.value) }),
          el("button", { class: "bad", text: "무시", onclick: () => decide(r.id, "deny") }),
        ),
      );
    }
    return card;
  }

  async function renameDevice(d) {
    const next = prompt("새 공기계 이름을 입력해 주세요 (최대 40자)", d.name || "");
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed) return toast("이름을 입력해 주세요");
    const r = await api("devices/" + d.id + "/rename", { name: trimmed });
    if (r.error) toast("이름을 바꾸지 못했어요");
    else {
      toast("이름을 '" + r.name + "'(으)로 바꿨어요");
      refresh();
    }
  }

  async function unpairDevice(d) {
    if (!confirm("'" + d.name + "' 연결을 해제할까요? 다시 쓰려면 QR로 연결해야 해요.")) return;
    const r = await api("unpair", { deviceId: d.id });
    if (r.error) toast("해제하지 못했어요");
    else {
      toast("'" + d.name + "' 연결을 해제했어요");
      refresh();
    }
  }

  function renderPairing() {
    const list = devicesList();
    const cur = currentDevice();
    $("deviceCount").textContent = list.length ? list.length + "대" : "";
    const info = $("pairedInfo");
    info.replaceChildren();
    for (const dev of list) {
      const d = dev.info || {};
      const model = [d.manufacturer, d.model].filter(Boolean).join(" ").trim();
      const sub = [model && model !== dev.name ? model : "", "연결 " + new Date(dev.pairedAt).toLocaleDateString("ko-KR")].filter(Boolean).join(" · ");
      info.append(
        el(
          "div",
          { class: "device-row" },
          el(
            "div",
            { class: "cell-text", onclick: () => selectDevice(dev.id), style: "cursor:pointer" },
            el(
              "b",
              {},
              el("span", { class: "pill " + (dev.online ? "ok" : "bad"), text: dev.online ? "온라인" : "오프라인" }),
              " ",
              dev.name || "공기계",
              cur && cur.id === dev.id && list.length > 1 ? " (선택됨)" : "",
            ),
            el("span", { text: sub }),
          ),
          el(
            "div",
            { class: "device-actions" },
            el("button", { class: "small", text: "이름", onclick: () => renameDevice(dev) }),
            el("button", { class: "small bad", text: "해제", onclick: () => unpairDevice(dev) }),
          ),
        ),
      );
    }
    $("btnPair").textContent = list.length ? "공기계 추가 (QR)" : "연결 QR 만들기";
  }

  function renderAccount() {
    const name = state.account && state.account.username;
    $("whoami").textContent = name ? "@" + name : "";
    if (name) $("accountInfo").textContent = "@" + name;
  }

  function renderAgent() {
    const list = devicesList();
    const dev = currentDevice();
    const bar = $("aiScopeBar");
    bar.classList.toggle("hidden", !dev);
    if (dev) {
      $("btnScopeDevice").textContent = dev.name + " 전용";
      $("btnScopeDevice").classList.toggle("active", aiScope === "device");
      $("btnScopeAccount").classList.toggle("active", aiScope !== "device");
    }
    const { scope, agent: a } = activeAgent();
    $("aiScopeLabel").textContent = scope === "device" && dev ? dev.name + " 전용" : list.length > 1 ? "전체 폰 통합" : "";
    $("aiScopeHint").textContent =
      scope === "device" && dev
        ? "'" + dev.name + "'만 조작하는 전용 주소·토큰이에요. 폰마다 다른 AI에 연결할 때 쓰세요."
        : list.length > 1
          ? "연결된 모든 공기계(" + list.map((d) => d.name).join(", ") + ")를 폰 이름으로 골라 조작할 수 있는 통합 주소·토큰이에요."
          : "이 주소와 토큰으로 AI를 연결해요.";
    $("mcpUrl").value = a.mcpUrl;
    $("cliHint").textContent = "claude mcp add --transport http mano " + a.mcpUrl;
    $("restBase").textContent = a.restBase + "/<tool>";
    $("openapiLink").href = a.openapi;
    $("btnRotate").textContent =
      scope === "device" && dev
        ? "'" + dev.name + "' 전용 주소·토큰 새로 만들기"
        : "통합 주소·토큰 새로 만들기 (기존 연결 끊기)";
  }

  function renderPush() {
    const n = state.push.subscriptions.length;
    $("pushInfo").textContent = n ? "알림 받는 기기 " + n + "대" : "아직 알림 받는 기기가 없어요.";
    if (document.activeElement !== $("ntfyTopic")) $("ntfyTopic").value = state.ntfy.topic || "";
  }

  // Log lines come from the server in short technical form; show them in plain words.
  const LOG_WORDS = [
    [/APPROVAL_REQUIRED/g, "승인 요청"],
    [/BLOCKED/g, "차단됨"],
    [/PAUSED/g, "일시정지 중이라 안 함"],
    [/OFFLINE/g, "공기계 오프라인"],
    [/SCREEN_LOCKED/g, "화면 잠김"],
    [/^tap /, "누르기 "],
    [/^type /, "입력 "],
    [/^scroll /, "스크롤 "],
    [/^swipe /, "밀기 "],
    [/^key /, "키 "],
    [/^open /, "열기 "],
    [/^screen\b/, "화면 보기"],
    [/^status\b/, "상태 확인"],
    [/^wait\b/, "기다리기"],
    [/ → /g, " → "],
  ];
  function friendlyLog(t) {
    let out = String(t || "");
    for (const [re, word] of LOG_WORDS) out = out.replace(re, word);
    return out;
  }

  function renderLog() {
    const box = $("log");
    box.replaceChildren();
    const multi = devicesList().length > 1;
    for (const l of state.logs || []) {
      const t = new Date(l.ts);
      const summary = el("span", { class: l.ok ? "" : "err" });
      if (multi && l.deviceName) summary.append(el("span", { class: "dev-tag", text: l.deviceName }));
      summary.append(friendlyLog(l.summary));
      box.append(
        el(
          "div",
          {},
          el("span", { class: "t", text: t.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }) }),
          el("span", { class: "who " + l.origin, text: l.origin === "agent" ? "AI" : "나" }),
          summary,
        ),
      );
    }
    if (!box.childElementCount) box.append(el("p", { class: "muted", text: "기록이 없어요." }));
  }

  function makeLiveCard(dev) {
    const id = dev.id;
    const pill = el("span", { class: "pill" });
    const nameEl = el("b", {});
    const subEl = el("div", { class: "live-card-sub" });
    const img = el("img", { class: "screen", alt: (dev.name || "공기계") + " 화면" });
    const wrap = el("div", { class: "screen-wrap" }, img);
    const info = el("p", { class: "footnote tc" });
    const typeInput = el("input", { type: "text", placeholder: "입력할 글자 (먼저 입력칸을 탭)", autocomplete: "off" });

    const card = { id, root: null, pill, nameEl, subEl, wrap, img, info, size: null };

    img.addEventListener("click", async (ev) => {
      if (!card.size) return;
      const rect = img.getBoundingClientRect();
      const border = 6;
      const x = ((ev.clientX - rect.left - border) / (rect.width - border * 2)) * card.size.w;
      const y = ((ev.clientY - rect.top - border) / (rect.height - border * 2)) * card.size.h;
      const mark = el("span", { class: "tapmark" });
      mark.style.left = ev.clientX - rect.left + "px";
      mark.style.top = ev.clientY - rect.top + "px";
      wrap.append(mark);
      setTimeout(() => mark.remove(), 900);
      await control(id, "tap", { x: Math.round(x), y: Math.round(y) });
      afterAction(id);
    });

    const keyBtn = (label, key) =>
      el("button", {
        type: "button",
        text: label,
        onclick: async () => {
          await control(id, "key", { key });
          afterAction(id);
        },
      });
    const scrollBtn = (label, direction) =>
      el("button", {
        type: "button",
        text: label,
        onclick: async () => {
          await control(id, "scroll", { direction });
          afterAction(id);
        },
      });

    card.root = el(
      "div",
      { class: "live-card", id: "live-" + id },
      el(
        "div",
        { class: "live-card-head" },
        el("div", {}, el("div", { class: "live-card-title" }, pill, nameEl), subEl),
        el("button", { type: "button", class: "small", text: "새로고침", onclick: () => refreshScreen(id) }),
      ),
      el(
        "div",
        { class: "live" },
        wrap,
        info,
        el(
          "div",
          { class: "keys" },
          keyBtn("뒤로", "back"),
          keyBtn("홈", "home"),
          keyBtn("최근 앱", "recents"),
          scrollBtn("스크롤 ↑", "up"),
          scrollBtn("스크롤 ↓", "down"),
          keyBtn("엔터", "enter"),
        ),
        el(
          "div",
          { class: "typebar" },
          typeInput,
          el("button", {
            type: "button",
            class: "primary",
            text: "입력",
            onclick: async () => {
              if (!typeInput.value) return toast("입력할 글자를 써 주세요");
              const r = await control(id, "type", { text: typeInput.value });
              if (r && r.ok) typeInput.value = "";
              afterAction(id);
            },
          }),
        ),
      ),
    );
    return card;
  }

  function renderLiveGrid() {
    const grid = $("liveGrid");
    const list = devicesList();
    const main = document.querySelector("main");
    if (main) main.classList.toggle("wide", location.hash === "#screen" && list.length > 1);
    grid.classList.toggle("multi", list.length > 1);

    const activeIds = new Set(list.map((d) => d.id));
    for (const [id, card] of [...liveCards.entries()]) {
      if (!activeIds.has(id)) {
        card.root.remove();
        liveCards.delete(id);
      }
    }
    if (!list.length) {
      grid.replaceChildren(el("div", { class: "group empty" }, "연결된 공기계가 없어요", el("span", { text: "연결 탭에서 공기계를 먼저 추가해 주세요." })));
      return;
    }
    if (grid.firstElementChild && grid.firstElementChild.classList.contains("empty")) {
      grid.replaceChildren();
    }
    for (const dev of list) {
      let card = liveCards.get(dev.id);
      if (!card) {
        card = makeLiveCard(dev);
        liveCards.set(dev.id, card);
        grid.append(card.root);
      }
      card.pill.className = "pill " + (dev.online ? "ok" : "bad");
      card.pill.textContent = dev.online ? "온라인" : "오프라인";
      card.nameEl.textContent = dev.name || "공기계";
      const ph = dev.phone || {};
      const bits = [];
      if (typeof ph.battery === "number") bits.push("배터리 " + ph.battery + "%" + (ph.charging ? " ⚡" : ""));
      if (ph.app && (ph.app.label || ph.app.pkg)) bits.push(ph.app.label || ph.app.pkg);
      card.subEl.textContent = bits.join(" · ");
    }
  }

  async function refresh() {
    try {
      state = await api("state");
      renderPhoneBar();
      renderStatus();
      renderLiveGrid();
      renderRequests();
      renderPairing();
      renderAgent();
      renderAccount();
      renderPush();
      renderLog();
      $("version").textContent = "server v" + state.version;
    } catch (e) {
      console.warn(e);
    }
  }

  // ------------------------------------------------------------ actions

  async function decide(id, decision, answer, quiet) {
    const body = decision === "answer" ? { decision: "answer", answer: answer || "" } : { decision };
    if (decision === "answer" && !String(answer || "").trim()) return toast("답변을 입력해 주세요");
    const r = await api("requests/" + id, body);
    if (r.error) toast("처리 못 했어요: " + r.error);
    else if (!quiet) toast(decision === "approve" ? "승인했어요 — 공기계가 진행해요" : decision === "deny" ? "거절했어요" : "답변을 보냈어요");
    refresh();
  }

  async function control(deviceId, action, args) {
    if (!deviceId || busyDevices.has(deviceId)) return null;
    busyDevices.add(deviceId);
    try {
      const r = await api("control", { deviceId, action, args: args || {} });
      if (!r.ok) toast(r.error || r.code || "실패했어요");
      return r;
    } finally {
      busyDevices.delete(deviceId);
    }
  }

  async function refreshScreen(deviceId) {
    const id = deviceId || currentDevice()?.id;
    if (!id) return;
    const card = liveCards.get(id);
    const r = await control(id, "screen", { screenshot: true });
    if (!r || !r.ok || !card) return;
    const d = r.data || {};
    card.size = { w: d.w, h: d.h };
    if (d.shot) card.img.src = "data:image/jpeg;base64," + d.shot;
    else card.img.removeAttribute("src");
    const app = d.app ? d.app.label || d.app.pkg : "";
    card.info.textContent = (app ? app + " · " : "") + (d.shotErr ? "스크린샷 불가: " + d.shotErr : new Date().toLocaleTimeString("ko-KR"));
  }

  function refreshAllScreens(onlyEmpty = false) {
    const list = devicesList();
    for (const dev of list) {
      if (!dev.online) continue;
      const card = liveCards.get(dev.id);
      if (onlyEmpty && card && card.img.getAttribute("src")) continue;
      refreshScreen(dev.id);
    }
  }

  function afterAction(deviceId) {
    setTimeout(() => refreshScreen(deviceId), 700);
  }

  $("btnRefreshAll").addEventListener("click", () => refreshAllScreens(false));
  $("liveAuto").addEventListener("change", (e) => {
    clearInterval(liveTimer);
    if (e.target.checked) {
      refreshAllScreens(false);
      liveTimer = setInterval(() => {
        if (!document.hidden && location.hash === "#screen") refreshAllScreens(false);
      }, 2500);
    }
  });

  $("pauseToggle").addEventListener("change", async (e) => {
    const dev = currentDevice();
    const list = devicesList();
    if (dev && list.length > 1) {
      await api("pause", { paused: e.target.checked, deviceId: dev.id });
      toast(e.target.checked ? "'" + dev.name + "' AI 조작을 멈췄어요" : "'" + dev.name + "' AI 조작을 다시 허용했어요");
    } else {
      await api("pause", { paused: e.target.checked });
      toast(e.target.checked ? "AI 조작을 멈췄어요" : "AI 조작을 다시 허용했어요");
    }
    refresh();
  });

  $("btnScopeDevice").addEventListener("click", () => {
    aiScope = "device";
    try { localStorage.setItem("mano.aiScope", aiScope); } catch {}
    if (state) renderAgent();
  });
  $("btnScopeAccount").addEventListener("click", () => {
    aiScope = "account";
    try { localStorage.setItem("mano.aiScope", aiScope); } catch {}
    if (state) renderAgent();
  });

  $("btnPair").addEventListener("click", async () => {
    const name = $("pairName").value.trim();
    const r = await api("pair", name ? { name } : {});
    if (r.error) return toast("QR을 만들지 못했어요");
    $("pairUrl").value = r.url;
    $("pairQr").src = "/owner/api/qr?text=" + encodeURIComponent(r.url);
    $("pairBox").classList.remove("hidden");
    clearInterval(pairTimer);
    const tick = () => {
      const remain = r.expires - Date.now();
      $("pairTimer").textContent = remain > 0 ? "남은 시간 " + left(r.expires) + " · 공기계 카메라로 찍으세요" : "만료됐어요. 다시 만들어 주세요.";
      if (remain <= 0) clearInterval(pairTimer);
    };
    tick();
    pairTimer = setInterval(tick, 1000);
  });

  $("btnRotate").addEventListener("click", async () => {
    const { scope, dev } = activeAgent();
    const label = scope === "device" && dev ? "'" + dev.name + "' 전용" : "통합";
    if (!confirm(label + " 새 주소를 만들면 지금 AI에 등록한 주소는 더 이상 작동하지 않아요. 계속할까요?")) return;
    if (scope === "device" && dev) await api("devices/" + dev.id + "/agent-token", {});
    else await api("agent-token", {});
    toast("새 주소를 만들었어요. AI 커넥터 주소를 바꿔 주세요.");
    refresh();
  });

  async function copyText(text, done) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const t = el("textarea", { class: "hidden" });
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    toast(done);
  }

  $("btnGrokUrl").addEventListener("click", () => copyText(activeAgent().agent.mcpUrl, "주소를 복사했어요. Grok 커넥터에 붙여 넣으세요"));
  $("btnGrokPrompt").addEventListener("click", () => copyText(activeAgent().agent.rolePrompt, "첫 프롬프트를 복사했어요. 그록봇에 붙여 넣으세요"));
  $("btnPassword").addEventListener("click", async () => {
    const current = $("pwCurrent").value;
    const next = $("pwNext").value;
    if (next.length < 8) return toast("새 비밀번호는 8자 이상이어야 해요");
    const res = await fetch("/owner/api/password", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Sonbal": "1" },
      body: JSON.stringify({ current, next }),
    });
    if (res.ok) {
      $("pwCurrent").value = "";
      $("pwNext").value = "";
      toast("비밀번호를 바꿨어요");
    } else toast(res.status === 403 ? "지금 비밀번호가 맞지 않아요" : "바꾸지 못했어요");
  });

  $("btnDeleteAccount").addEventListener("click", async () => {
    if (!confirm("정말 계정과 모든 데이터를 지울까요? 되돌릴 수 없어요.")) return;
    const res = await fetch("/owner/api/delete-account", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Sonbal": "1" },
      body: JSON.stringify({ password: $("delPw").value }),
    });
    if (res.ok) location.href = "/account/delete?done=1";
    else toast(res.status === 403 ? "비밀번호가 맞지 않아요" : "삭제하지 못했어요");
  });

  $("btnPickleBrief").addEventListener("click", () => copyText(activeAgent().agent.pickleBrief, "안내문을 복사했어요. 피클 채팅창에 붙여 넣으세요"));
  $("btnPickleToken").addEventListener("click", () => copyText(activeAgent().agent.token, "토큰을 복사했어요. 피클이 물어볼 때 붙여 넣으세요"));

  document.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const input = $(b.dataset.copy);
      try {
        await navigator.clipboard.writeText(input.value);
      } catch (e) {
        input.select();
        document.execCommand("copy");
      }
      toast("복사했어요");
    }),
  );

  $("btnLoginQr").addEventListener("click", async () => {
    const r = await api("login-link", {});
    if (r.error) return toast("만들지 못했어요");
    $("loginQr").src = "/owner/api/qr?text=" + encodeURIComponent(r.url);
    $("loginBox").classList.remove("hidden");
  });

  $("btnNtfyGen").addEventListener("click", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    $("ntfyTopic").value = "sonbal_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  });
  $("btnNtfySave").addEventListener("click", async () => {
    const r = await api("ntfy", { topic: $("ntfyTopic").value.trim() });
    toast(r.error ? "토픽은 영문·숫자 12~64자로 해 주세요" : r.topic ? "저장했어요" : "ntfy 알림을 껐어요");
    refresh();
  });

  // ------------------------------------------------------------ web push

  function b64ToBytes(b64) {
    const pad = "=".repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (isIos && !standalone) $("iosHint").classList.remove("hidden");

  $("btnPush").addEventListener("click", async () => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      toast(isIos ? "홈 화면에 추가한 뒤 그 아이콘으로 열어 주세요" : "이 브라우저는 알림을 지원하지 않아요");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return toast("알림 권한이 꺼져 있어요");
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const { publicKey } = await api("push/key");
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const current = new Uint8Array(sub.options.applicationServerKey || []);
        const wanted = b64ToBytes(publicKey);
        if (current.length && current.join() !== wanted.join()) {
          await sub.unsubscribe();
          sub = null;
        }
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      const r = await api("push/subscribe", { subscription: sub.toJSON() });
      toast(r.error ? "등록 실패: " + r.error : "이 기기로 알림이 와요 ✅");
      refresh();
    } catch (e) {
      toast("알림 등록 실패: " + e.message);
    }
  });
  $("btnPushTest").addEventListener("click", async () => {
    await api("push/test", {});
    toast("테스트 알림을 보냈어요");
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (ev) => {
      if (ev.data && ev.data.type === "open") {
        const u = new URL(ev.data.url);
        location.hash = u.hash;
        refresh();
      }
    });
  }

  window.addEventListener("hashchange", () => {
    if (location.hash.startsWith("#req-")) refresh();
  });
  showTab();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 4000);
})();
