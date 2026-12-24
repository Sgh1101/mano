// Mano owner console. Plain DOM code: every piece of text that came from the phone or the AI
// (app names, button labels, request titles, device names) is untrusted and only ever set through
// textContent. Parts of the page that hold input (setup steps, answers to the AI) are re-built only
// when what they show changes, so the 4-second refresh never wipes what the owner is typing.
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem(k);
        return v === null ? d : v;
      } catch (e) {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(k, v);
      } catch (e) {
        /* private mode */
      }
    },
  };

  let state = null;
  let selectedDeviceId = store.get("mano.selectedDevice", "");
  let aiScope = store.get("mano.aiScope", "device"); // "device" | "account"
  let aiChoice = store.get("mano.ai", "claude");
  const liveCards = new Map(); // deviceId -> card
  const busyDevices = new Set();
  const openSteps = new Set(); // setup steps the owner opened by hand
  let liveTimer = null;
  let pollTimer = null;
  let pair = null; // pairing in progress: { url, expires, knownIds }
  let installPrompt = null; // Android Chrome "add to home screen"
  let thisPush = null; // this browser's push endpoint ("" = none, null = unknown)
  let seenOnline = null; // device ids seen online, to celebrate the first connection
  let lastAiSeen = undefined;
  let firstLoad = true;
  let setupSeen = false; // the full setup was on screen during this visit: finish all three steps there
  let celebrated = false;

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

  function svgIcon(id, cls) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    if (cls) svg.setAttribute("class", cls);
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.append(use);
    return svg;
  }

  /** Our own copy text with **bold** and `code`; never used for text from the phone or the AI. */
  function rich(text) {
    const frag = document.createDocumentFragment();
    const re = /\*\*(.+?)\*\*|`(.+?)`/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.append(text.slice(last, m.index));
      frag.append(m[1] !== undefined ? el("b", { text: m[1] }) : el("code", { text: m[2] }));
      last = re.lastIndex;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function stepsList(items, cls) {
    const ol = el("ol", { class: "steps" + (cls ? " " + cls : "") });
    for (const t of items) ol.append(el("li", {}, rich(t)));
    return ol;
  }

  let toastTimer = null;
  function toast(msg) {
    document.querySelectorAll(".toast").forEach((t) => t.remove());
    const t = el("div", { class: "toast", role: "status", text: msg });
    document.body.append(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 2800);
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
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  async function copyText(text, done) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const t = el("textarea", { class: "offscreen", readonly: true });
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    toast(done);
  }

  /** A bottom sheet in place of confirm()/prompt(); resolves to true / the typed text, or null. */
  function sheet({ title, body, input, okText = "확인", cancelText = "취소", danger = false }) {
    const fallback = () => (input ? prompt(title, input.value || "") : confirm(title + (body ? "\n\n" + body : "")) || null);
    const dlg = el("dialog", { class: "sheet" });
    if (typeof dlg.showModal !== "function") return Promise.resolve(fallback());
    return new Promise((resolve) => {
      const field = input
        ? el("input", { type: "text", maxlength: String(input.max || 40), placeholder: input.placeholder || "", autocomplete: "off", "aria-label": title })
        : null;
      if (field) field.value = input.value || "";
      const ok = el("button", { type: "button", class: danger ? "bad solid" : "primary", text: okText });
      const cancel = el("button", { type: "button", class: "secondary", text: cancelText });
      dlg.append(el("h3", { text: title }), body ? el("p", { class: "sheet-body", text: body }) : null, field, el("div", { class: "sheet-actions" }, cancel, ok));
      document.body.append(dlg);
      const close = (v) => {
        if (dlg.open) dlg.close();
        dlg.remove();
        resolve(v);
      };
      ok.addEventListener("click", () => close(field ? field.value : true));
      cancel.addEventListener("click", () => close(null));
      dlg.addEventListener("cancel", (e) => {
        e.preventDefault();
        close(null);
      });
      dlg.addEventListener("click", (e) => {
        // A tap on the backdrop lands on the dialog itself, outside its box.
        const r = dlg.getBoundingClientRect();
        if (e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) close(null);
      });
      if (field) field.addEventListener("keydown", (e) => e.key === "Enter" && close(field.value));
      dlg.showModal();
      (field || ok).focus();
    });
  }

  // ------------------------------------------------------------ state

  function devicesList() {
    return state && Array.isArray(state.devices) ? state.devices : [];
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

  function devicePaused(dev) {
    return !!(dev.paused.owner || dev.paused.global || dev.paused.phone);
  }

  function selectDevice(id) {
    selectedDeviceId = id;
    store.set("mano.selectedDevice", id);
    if (!state) return;
    render();
    if (location.hash === "#screen") liveCards.get(id)?.root.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /** Where first-run setup stands: phone, AI, notifications. */
  function setupState() {
    const list = devicesList();
    const ready = list.find((d) => d.online) || list.find((d) => d.lastSeen > 0) || null;
    const phone = ready ? "done" : list.length ? "waiting" : "none";
    const ai = state.ai && state.ai.firstSeen ? "done" : "none";
    const pushOn = state.push.subscriptions.length > 0 || !!state.ntfy.topic;
    const notify = pushOn ? "done" : store.get("mano.notifySkipped", "") === "1" ? "skipped" : "none";
    const doneCount = (phone === "done" ? 1 : 0) + (ai === "done" ? 1 : 0) + (notify !== "none" ? 1 : 0);
    const essentials = phone === "done" && ai === "done";
    return { phone, ai, notify, doneCount, ready, setupMode: !essentials || (setupSeen && notify === "none") };
  }

  const CATEGORY = {
    payment: "결제",
    identity: "본인인증",
    sensitive_app: "금융·인증 앱",
    destructive: "탈퇴·해지",
    custom: "내 규칙",
    question: "AI 질문",
  };
  const RISK = {
    payment: "승인하면 실제로 결제·주문이 진행돼요. 금액과 상품을 꼭 확인하세요.",
    identity: "본인인증이 진행돼요. 내가 시작한 일이 맞는지 확인하세요.",
    sensitive_app: "금융·인증 앱 안의 동작이에요. 내가 원한 일인지 확인하세요.",
    destructive: "탈퇴·해지·초기화는 되돌리기 어려워요.",
    custom: "내가 정한 규칙에 걸린 버튼이에요.",
  };
  const APPROVE_LABEL = { payment: "결제 승인", identity: "인증 진행" };
  const STATUS = {
    pending: ["대기 중", "warn"],
    approved: ["승인 · 실행 중", "ok"],
    done: ["승인 · 완료", "ok"],
    denied: ["거절함", "bad"],
    failed: ["실패", "bad"],
    expired: ["시간 초과", ""],
    answered: ["답변함", "ok"],
  };

  // ------------------------------------------------------------ AI choices

  const TEST_PROMPT = "마노로 공기계 배터리랑 지금 화면 알려 줘";
  const AIS = [
    {
      id: "claude",
      name: "Claude",
      steps: [
        "아래 **주소 복사**를 눌러요.",
        "Claude(웹·앱) → **설정 → 커넥터 → 커스텀 커넥터 추가** → 이름 `마노`, URL에 붙여넣기 → **추가**.",
        "새 대화의 도구 메뉴에서 **마노**가 켜져 있는지 확인해요.",
      ],
      buttons: [["주소 복사", "mcpUrl", true], ["첫 프롬프트 복사", "rolePrompt"]],
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      steps: [
        "아래 **주소 복사**를 눌러요.",
        "ChatGPT → **설정 → 앱 및 커넥터 → 고급 설정 → 개발자 모드** 켜기.",
        "**커넥터 만들기** → MCP 서버 URL에 붙여넣기, 인증 **없음** → 만들기.",
        "새 대화에서 ＋ → **개발자 모드** → **마노**를 골라요.",
      ],
      buttons: [["주소 복사", "mcpUrl", true], ["첫 프롬프트 복사", "rolePrompt"]],
    },
    {
      id: "grok",
      name: "그록",
      steps: [
        "**주소 복사** → grok.com/connectors (그록봇은 봇 설정의 **Connectors**) → **New Connector → Custom** → 붙여넣기. 인증은 없음.",
        "**첫 프롬프트 복사** → 그록봇 역할(지시사항)이나 첫 채팅에 붙여넣기.",
      ],
      buttons: [["주소 복사", "mcpUrl", true], ["첫 프롬프트 복사", "rolePrompt"]],
    },
    {
      id: "pickle",
      name: "피클",
      steps: [
        "**안내문 복사** → 피클 채팅창에 그대로 붙여넣기.",
        "피클이 토큰을 물어보면 **토큰 복사** → 붙여넣기.",
        "피클이 공기계 배터리와 지금 앱을 알려 주면 연결 완료.",
      ],
      buttons: [["안내문 복사", "pickleBrief", true], ["토큰 복사", "token"]],
      note: "토큰은 공기계 열쇠예요. 피클이 물어볼 때만 붙여 넣으세요.",
    },
    {
      id: "other",
      name: "기타",
      steps: [
        "**Claude Code**: 아래 **명령 복사** → 터미널에 붙여넣기.",
        "**Cursor 등 MCP 앱**: 주소를 MCP 서버(HTTP)로 추가해요.",
        "**MCP가 없는 AI**: REST API로 연결해요. 헤더 `Authorization: Bearer <토큰>`, 명세는 아래 openapi.json.",
      ],
      buttons: [["주소 복사", "mcpUrl", true], ["명령 복사", "cli"], ["토큰 복사", "token"]],
      showUrl: true,
    },
  ];
  const COPIED = {
    mcpUrl: "주소를 복사했어요. AI 커넥터에 붙여 넣으세요",
    rolePrompt: "첫 프롬프트를 복사했어요. AI 채팅에 붙여 넣으세요",
    pickleBrief: "안내문을 복사했어요. 피클 채팅창에 붙여 넣으세요",
    token: "토큰을 복사했어요. 물어볼 때만 붙여 넣으세요",
    cli: "명령을 복사했어요. 터미널에 붙여 넣으세요",
  };

  function agentValue(key) {
    const a = activeAgent().agent;
    if (key === "cli") return "claude mcp add --transport http mano " + a.mcpUrl;
    return a[key] || "";
  }

  /** The AI picker: chips for each assistant, then its steps and copy buttons. Built once per container. */
  function buildAiConnect(box) {
    box.replaceChildren();
    const chips = el("div", { class: "chips", role: "tablist", "aria-label": "쓰는 AI" });
    const panel = el("div", { class: "ai-panel" });
    const status = el("div", { class: "ai-status" });
    for (const ai of AIS) {
      chips.append(
        el("button", {
          type: "button",
          role: "tab",
          class: "chip",
          "data-ai": ai.id,
          text: ai.name,
          onclick: () => {
            aiChoice = ai.id;
            store.set("mano.ai", ai.id);
            document.querySelectorAll(".ai-connect").forEach(fillAiConnect);
          },
        }),
      );
    }
    const test = el(
      "div",
      { class: "try-row test-row" },
      el("span", { class: "try-text" }, "연결 확인: AI에게 ‘", el("b", { text: TEST_PROMPT }), "’라고 해 보세요"),
      el("button", { type: "button", class: "small", onclick: () => copyText(TEST_PROMPT, "문장을 복사했어요. AI 채팅에 붙여 넣으세요") }, svgIcon("i-copy"), "복사"),
    );
    box.classList.add("ai-connect");
    box.append(chips, panel, status, test);
    fillAiConnect(box);
  }

  function fillAiConnect(box) {
    const ai = AIS.find((a) => a.id === aiChoice) || AIS[0];
    box.querySelectorAll(".chip").forEach((c) => {
      const on = c.dataset.ai === ai.id;
      c.classList.toggle("active", on);
      c.setAttribute("aria-selected", on ? "true" : "false");
    });
    const panel = box.querySelector(".ai-panel");
    panel.replaceChildren(stepsList(ai.steps));
    if (ai.showUrl) {
      const input = el("input", { readonly: true, class: "mono-input", "data-agent": "mcpUrl", "aria-label": "MCP 주소" });
      panel.append(el("div", { class: "copy" }, input));
    }
    const row = el("div", { class: "btn-grid n" + ai.buttons.length });
    for (const [label, key, primary] of ai.buttons) {
      row.append(
        el("button", { type: "button", class: primary ? "primary" : "", onclick: () => copyText(agentValue(key), COPIED[key]) }, svgIcon("i-copy"), label),
      );
    }
    panel.append(row);
    if (ai.showUrl) {
      panel.append(el("p", { class: "footnote flush" }, "REST: ", el("code", { "data-agent": "restBase" }), " · ", el("a", { "data-agent": "openapi", target: "_blank", rel: "noreferrer", text: "openapi.json" })));
    }
    if (ai.note) panel.append(el("p", { class: "footnote flush", text: ai.note }));
    refreshAiTexts(box);
  }

  /** Values that change when the phone or the scope changes, updated in place. */
  function refreshAiTexts(box) {
    const a = activeAgent().agent;
    box.querySelectorAll("[data-agent=mcpUrl]").forEach((i) => (i.value = a.mcpUrl));
    box.querySelectorAll("[data-agent=restBase]").forEach((c) => (c.textContent = "POST " + a.restBase + "/<도구>"));
    box.querySelectorAll("[data-agent=openapi]").forEach((l) => (l.href = a.openapi));
    const status = box.querySelector(".ai-status");
    if (!status) return;
    const seen = state.ai && state.ai.lastSeen;
    status.replaceChildren();
    if (seen) {
      status.className = "ai-status ok";
      status.append(svgIcon("i-check"), el("span", { text: "AI 연결됨 · 마지막 접속 " + ago(seen) }));
    } else {
      status.className = "ai-status";
      status.append(el("span", { class: "spinner" }), el("span", { text: "AI가 처음 접속하면 바로 여기 표시돼요" }));
    }
  }

  // ------------------------------------------------------------ pairing a phone

  async function startPairing(nameInput) {
    const name = (nameInput && nameInput.value.trim()) || "";
    const r = await api("pair", name ? { name } : {});
    if (r.error) return toast("QR을 만들지 못했어요. 잠시 뒤 다시 해 주세요");
    pair = { url: r.url, expires: r.expires, knownIds: new Set(devicesList().map((d) => d.id)) };
    render();
    schedulePoll(1500);
  }

  function pairPanel() {
    const box = el("div", { class: "qr-panel" });
    if (!pair) return box;
    box.append(el("div", { class: "qr" }, el("img", { src: "/owner/api/qr?text=" + encodeURIComponent(pair.url), alt: "공기계 연결 QR", width: "224", height: "224" })));
    box.append(
      el("p", { class: "qr-caption" }, el("span", { class: "spinner" }), el("span", { text: "공기계 카메라로 찍으세요 · 남은 시간 " }), el("span", { class: "countdown", "data-expires": String(pair.expires), text: left(pair.expires) })),
    );
    box.append(
      stepsList(
        [
          "열린 페이지에서 **앱 내려받기** → 설치 (이미 있으면 건너뛰기)",
          "**마노 앱에서 연결하기** → 앱에서 **연결**",
          "앱 안내대로 **접근성 권한**을 켜면 끝",
        ],
        "compact",
      ),
    );
    const row = el("div", { class: "row center" });
    row.append(el("button", { type: "button", class: "small", onclick: () => copyText(pair.url, "연결 링크를 복사했어요. 공기계로 보내 여세요") }, svgIcon("i-copy"), "링크 복사"));
    if (navigator.share) {
      row.append(
        el(
          "button",
          {
            type: "button",
            class: "small",
            onclick: () => navigator.share({ title: "마노 공기계 연결", text: "공기계에서 이 링크를 열어 주세요 (10분 유효)", url: pair.url }).catch(() => {}),
          },
          svgIcon("i-share"),
          "공유",
        ),
      );
    }
    row.append(
      el("button", {
        type: "button",
        class: "small text-btn",
        text: "취소",
        onclick: () => {
          pair = null;
          render();
        },
      }),
    );
    box.append(row);
    return box;
  }

  function pairStart(compact) {
    const box = el("div", { class: "pair-start" });
    if (!compact) box.append(el("p", { class: "cell-note" }, rich("집에 둘 **안드로이드 공기계**(7.0 이상)를 와이파이에 연결하고 충전기에 꽂아 두세요.")));
    const name = el("input", { type: "text", placeholder: "폰 이름 (선택, 예: 거실폰)", maxlength: "40", autocomplete: "off", "aria-label": "폰 이름 (선택)" });
    const go = el("button", { type: "button", class: "primary big", onclick: () => startPairing(name) }, svgIcon("i-qr"), "연결 QR 만들기");
    name.addEventListener("keydown", (e) => e.key === "Enter" && startPairing(name));
    box.append(el("div", { class: "pair-form" }, name, go));
    box.append(el("p", { class: "footnote flush" }, "QR을 찍을 수 없으면 공기계에서 ", el("a", { href: "/download", target: "_blank", text: "앱 받기 페이지" }), "를 먼저 열어 설치해도 돼요."));
    return box;
  }

  function waitingPanel(dev) {
    const box = el("div", { class: "wait-panel" });
    box.append(el("p", { class: "waiting" }, el("span", { class: "spinner" }), el("span", { text: "‘" + (dev.name || "공기계") + "’의 신호를 기다리는 중…" })));
    box.append(
      stepsList([
        "공기계의 **마노 앱**을 열어요.",
        "**준비 체크리스트**에서 접근성 사용 안내에 **동의** → **접근성 서비스 켜기**.",
        "회색으로 막혀 있으면: **앱 정보 → 오른쪽 위 ⋮ → 제한된 설정 허용** 후 다시 켜요.",
      ]),
    );
    box.append(el("p", { class: "footnote flush", text: "켜지는 순간 이 표시가 바뀌어요. 공기계가 와이파이에 연결돼 있어야 해요." }));
    box.append(
      el("button", {
        type: "button",
        class: "small text-btn",
        text: "QR 다시 만들기",
        onclick: () => startPairing(null),
      }),
    );
    return box;
  }

  // ------------------------------------------------------------ notifications

  function b64ToBytes(b64) {
    const pad = "=".repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  async function enablePush() {
    if (!pushSupported) {
      toast(isIos ? "홈 화면에 추가한 뒤 그 아이콘으로 열어 주세요" : "이 브라우저는 알림을 지원하지 않아요. ntfy 앱으로 받아 보세요");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return toast("알림 권한이 꺼져 있어요. 브라우저 설정에서 허용해 주세요");
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const { publicKey } = await api("push/key");
      let sub = await reg.pushManager.getSubscription();
      if (sub) {
        const current = new Uint8Array(sub.options.applicationServerKey || []);
        if (current.length && current.join() !== b64ToBytes(publicKey).join()) {
          await sub.unsubscribe();
          sub = null;
        }
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      const r = await api("push/subscribe", { subscription: sub.toJSON() });
      thisPush = sub.endpoint;
      toast(r.error ? "등록하지 못했어요: " + r.error : "이 기기로 알림이 와요 ✅");
      refresh();
    } catch (e) {
      toast("알림을 켜지 못했어요: " + e.message);
    }
  }

  async function checkThisPush() {
    if (!pushSupported) return (thisPush = "");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      thisPush = sub ? sub.endpoint : "";
    } catch (e) {
      thisPush = "";
    }
    if (state) render();
  }

  function thisDeviceSubscribed() {
    return !!thisPush && state.push.subscriptions.some((s) => s.endpoint === thisPush);
  }

  /** Turn-on block shared by setup step 3 and the settings tab. */
  function notifyPanel(inSetup) {
    const box = el("div", { class: "notify-panel" });
    const on = thisDeviceSubscribed();
    if (!inSetup) {
      box.append(
        el("p", { class: "notify-state " + (on ? "ok" : "") }, el("span", { class: "dot" }), el("span", { text: on ? "이 기기에서 알림을 받고 있어요" : "이 기기는 아직 알림이 꺼져 있어요" })),
      );
    }
    box.append(el("p", { class: "cell-note", text: "결제·본인인증 직전이나 AI가 질문할 때 알려 줘요. 알림을 누르면 바로 승인 화면이 열려요." }));
    if (isIos && !standalone) {
      box.append(
        el(
          "div",
          { class: "callout info" },
          el("b", { text: "아이폰은 홈 화면에 먼저 추가해야 알림이 와요 (iOS 16.4+)" }),
          stepsList(["Safari 아래쪽 **공유** 버튼", "**홈 화면에 추가**", "홈 화면의 **마노** 아이콘으로 열고 여기서 알림 켜기"], "compact"),
        ),
      );
    }
    const row = el("div", { class: inSetup ? "stack" : "btn-grid n2" });
    if (!(isIos && !standalone)) {
      row.append(el("button", { type: "button", class: (on && !inSetup ? "" : "primary") + (inSetup ? " big" : ""), onclick: enablePush }, svgIcon("i-bell"), on ? "다시 등록" : "이 기기에서 알림 받기"));
    }
    if (!inSetup) {
      row.append(
        el("button", {
          type: "button",
          text: "테스트 알림",
          onclick: async () => {
            await api("push/test", {});
            toast(state.push.subscriptions.length || state.ntfy.topic ? "테스트 알림을 보냈어요" : "알림 받는 기기가 아직 없어요");
          },
        }),
      );
    } else {
      row.append(
        el("button", {
          type: "button",
          class: "text-btn",
          text: "나중에 할게요",
          onclick: () => {
            store.set("mano.notifySkipped", "1");
            render();
          },
        }),
      );
    }
    box.append(row);
    if (installPrompt) {
      box.append(
        el(
          "div",
          { class: "install-row" },
          el("span", { class: "cell-text" }, el("b", { text: "홈 화면에 추가" }), el("span", { text: "앱처럼 바로 열리고 알림도 안정적으로 와요" })),
          el("button", {
            type: "button",
            class: "small",
            text: "추가",
            onclick: async () => {
              const p = installPrompt;
              installPrompt = null;
              p.prompt();
              await p.userChoice.catch(() => null);
              render();
            },
          }),
        ),
      );
    }
    if (!inSetup) {
      const n = state.push.subscriptions.length;
      box.append(el("p", { class: "footnote flush", text: n ? "알림 받는 기기 " + n + "대" + (state.ntfy.topic ? " · ntfy 사용 중" : "") : state.ntfy.topic ? "ntfy로 받는 중" : "아직 알림 받는 기기가 없어요." }));
    }
    return box;
  }

  // ------------------------------------------------------------ rendering: home

  function renderTop() {
    const list = devicesList();
    const dev = currentDevice();
    const online = list.filter((d) => d.online).length;
    let text;
    let cls;
    if (!list.length) [text, cls] = ["폰 미연결", "bad"];
    else if (list.length > 1) [text, cls] = [online + "/" + list.length + "대 온라인", online ? "ok" : "bad"];
    else if (!dev.online) [text, cls] = [dev.lastSeen ? "폰 오프라인" : "연결 대기", dev.lastSeen ? "bad" : "warn"];
    else if (devicePaused(dev)) [text, cls] = ["일시정지", "warn"];
    else [text, cls] = ["연결됨", "ok"];
    const top = $("topStatus");
    top.className = "pill " + cls;
    top.replaceChildren(el("span", { class: "dot" }), text);
    const pending = (state.requests || []).filter((r) => r.status === "pending").length;
    $("tabBadge").textContent = String(pending);
    $("tabBadge").classList.toggle("hidden", !pending);
    document.title = (pending ? "(" + pending + ") " : "") + "마노 관리";
  }

  function renderPhoneBar() {
    const bar = $("phoneBar");
    const list = devicesList();
    bar.replaceChildren();
    bar.classList.toggle("hidden", list.length < 2);
    if (list.length < 2) return;
    const cur = currentDevice();
    for (const d of list) {
      bar.append(
        el(
          "button",
          { type: "button", class: "phone-chip" + (cur && cur.id === d.id ? " active" : ""), "aria-pressed": cur && cur.id === d.id ? "true" : "false", onclick: () => selectDevice(d.id) },
          el("span", { class: "dot" + (d.online ? " ok" : "") }),
          d.name || "공기계",
        ),
      );
    }
  }

  function renderStatus() {
    const list = devicesList();
    const dev = currentDevice();
    const pending = (state.requests || []).filter((r) => r.status === "pending").length;
    let title;
    let sub;
    let tone;
    if (!dev) [title, sub, tone] = ["공기계를 연결해 주세요", "연결 탭에서 QR로 연결해요", "bad"];
    else if (!dev.online) [title, sub, tone] = ["공기계가 오프라인이에요", "마지막 연결 " + ago(dev.lastSeen) + " · 전원·와이파이와 마노 접근성 권한을 확인해 주세요", "bad"];
    else if (devicePaused(dev)) [title, sub, tone] = ["AI가 쉬고 있어요", "일시정지 중에는 AI의 모든 명령을 거절해요", "warn"];
    else if (pending) [title, sub, tone] = ["승인을 기다리고 있어요", "확인할 요청 " + pending + "건 · 아래에서 화면을 보고 정해 주세요", "warn"];
    else [title, sub, tone] = ["AI가 일할 준비가 됐어요", "결제·본인인증 직전에는 꼭 멈추고 물어볼게요", "ok"];
    $("hero").className = "hero " + tone;
    const model = dev ? [(dev.info || {}).manufacturer || "", (dev.info || {}).model || ""].join(" ").trim() : "";
    $("heroKicker").textContent = dev ? dev.name + (model && model !== dev.name ? " · " + model : "") : "공기계 없음";
    $("heroTitle").textContent = title;
    $("heroSub").textContent = sub;
    const grid = $("statusGrid");
    grid.replaceChildren();
    const stat = (label, value) => grid.append(el("div", { class: "stat" }, el("span", { text: label }), el("b", { text: value })));
    if (dev) {
      const ph = dev.phone || {};
      if (typeof ph.battery === "number") stat("배터리", ph.battery + "%" + (ph.charging ? " ⚡" : ""));
      if (dev.online && ph.app) stat("지금 화면", ph.app.label || ph.app.pkg || "-");
      if (!dev.online) stat("마지막 연결", ago(dev.lastSeen));
    }
    if (state.ai && state.ai.lastSeen) stat("AI 최근 접속", ago(state.ai.lastSeen));
    $("pauseLabel").textContent = dev && list.length > 1 ? dev.name + " AI 일시정지" : "AI 일시정지";
    $("pauseToggle").checked = dev ? !!(dev.paused.owner || dev.paused.global) : !!state.paused.owner;
    const note = $("pauseNote");
    note.classList.toggle("hidden", !(dev && dev.paused.phone));
    if (dev && dev.paused.phone) note.textContent = "공기계에서 직접 일시정지했어요. 공기계의 마노 알림에서 ‘재개’를 누르면 풀려요.";
  }

  function phoneStep(s) {
    const list = devicesList();
    const step = { id: "phone", title: "공기계 연결" };
    if (pair) return { ...step, status: "current", sub: "공기계 카메라로 QR을 찍어요", key: "qr:" + pair.url, body: pairPanel };
    if (s.phone === "done") return { ...step, status: "done", sub: s.ready.name + (s.ready.online ? " · 온라인" : " · 오프라인"), key: "done" };
    if (s.phone === "waiting") {
      const dev = list.find((d) => !d.lastSeen) || list[0];
      return { ...step, status: "current", sub: "‘" + dev.name + "’ 연결됨 · 접근성 권한을 기다리는 중", key: "wait:" + dev.id, body: () => waitingPanel(dev) };
    }
    return { ...step, status: "current", sub: "QR 하나로 연결해요 · 1분", key: "start", body: () => pairStart(false) };
  }

  function aiStep(s) {
    const step = { id: "ai", title: "AI 연결" };
    if (s.ai === "done") return { ...step, status: "done", sub: "연결됨 · 마지막 접속 " + ago(state.ai.lastSeen), key: "done" };
    const body = () => {
      const box = el("div", {});
      buildAiConnect(box);
      return box;
    };
    return { ...step, status: s.phone === "done" ? "current" : "todo", sub: "Claude·ChatGPT·그록·피클 중 쓰는 AI 하나", key: "pick", body };
  }

  function notifyStep(s) {
    const step = { id: "notify", title: "승인 알림 켜기" };
    if (s.notify === "done") {
      const n = state.push.subscriptions.length;
      return { ...step, status: "done", sub: n ? "알림 받는 기기 " + n + "대" : "ntfy로 받는 중", key: "done" };
    }
    if (s.notify === "skipped") return { ...step, status: "done", skipped: true, sub: "건너뜀 · 설정 탭에서 언제든 켤 수 있어요", key: "skipped" };
    const ready = s.phone === "done" && s.ai === "done";
    return { ...step, status: ready ? "current" : "todo", sub: "결제·본인인증 직전에 내 폰으로 알려 줘요", key: "ask:" + (installPrompt ? 1 : 0) + (isIos && !standalone ? "i" : ""), body: () => notifyPanel(true) };
  }

  function renderSetup(s) {
    const wrap = $("setup");
    const reminderOnly = !s.setupMode && s.notify === "none";
    wrap.classList.toggle("hidden", !s.setupMode && !reminderOnly);
    wrap.classList.toggle("reminder", reminderOnly);
    wrap.querySelector(".setup-head").classList.toggle("hidden", reminderOnly);
    const steps = s.setupMode ? [phoneStep(s), aiStep(s), notifyStep(s)] : reminderOnly ? [notifyStep(s)] : [];
    if (s.setupMode) {
      $("setupCount").textContent = s.doneCount + "/3";
      $("setupBar").style.width = Math.max(6, Math.round((s.doneCount / 3) * 100)) + "%";
      let title = "마노를 준비해요";
      let sub = "세 단계, 3분이면 끝나요. 이 화면을 켜 둔 채로 따라 하세요.";
      if (s.phone === "waiting" && !pair) [title, sub] = ["접근성 권한만 켜면 돼요", "공기계의 마노 앱에서 안내대로 켜 주세요."];
      else if (s.phone === "done" && s.ai === "done") [title, sub] = ["마지막으로 알림을 켜요", "결제·본인인증 직전에 내 폰으로 바로 물어볼 수 있어요."];
      else if (s.phone === "done") [title, sub] = ["이제 AI를 연결해요", "쓰는 AI에 주소 하나만 붙여 넣으면 끝나요."];
      $("setupTitle").textContent = title;
      $("setupSub").textContent = sub;
    }
    // The first unfinished step is open; others open when tapped.
    let currentMarked = false;
    for (const st of steps) {
      if (st.status !== "done" && !currentMarked) {
        st.isCurrent = true;
        currentMarked = true;
      }
    }
    const box = $("setupSteps");
    const keep = new Set(steps.map((x) => x.id));
    box.querySelectorAll(":scope > li").forEach((li) => keep.has(li.dataset.step) || li.remove());
    steps.forEach((st, i) => {
      let li = box.querySelector(':scope > li[data-step="' + st.id + '"]');
      if (!li) {
        li = el("li", { class: "stepcard", "data-step": st.id });
        const head = el("button", { type: "button", class: "stepcard-head" }, el("span", { class: "step-mark" }), el("span", { class: "cell-text" }, el("b"), el("span")), svgIcon("i-chev", "chev"));
        head.addEventListener("click", () => {
          if (openSteps.has(st.id)) openSteps.delete(st.id);
          else openSteps.add(st.id);
          render();
        });
        li.append(head, el("div", { class: "stepcard-body" }));
        box.append(li);
      }
      if (box.children[i] !== li) box.insertBefore(li, box.children[i]);
      const open = st.status !== "done" && (st.isCurrent || openSteps.has(st.id));
      li.className = "stepcard " + (st.status === "done" ? "done" : st.isCurrent ? "current" : "todo") + (open ? " open" : "") + (st.skipped ? " skipped" : "");
      const mark = li.querySelector(".step-mark");
      mark.className = "step-mark" + (st.status === "done" && !st.skipped ? " done" : st.isCurrent ? " next" : "");
      mark.replaceChildren(st.status === "done" && !st.skipped ? svgIcon("i-check") : document.createTextNode(reminderOnly ? "!" : String(i + 1)));
      li.querySelector(".stepcard-head b").textContent = st.title;
      li.querySelector(".stepcard-head .cell-text > span").textContent = st.sub;
      const head = li.querySelector(".stepcard-head");
      head.disabled = st.status === "done";
      head.setAttribute("aria-expanded", open ? "true" : "false");
      const body = li.querySelector(".stepcard-body");
      const key = open ? st.key : "";
      if (body.dataset.key !== key) {
        body.dataset.key = key;
        body.replaceChildren(open && st.body ? st.body() : "");
      }
    });
    box.querySelectorAll(".ai-connect").forEach(refreshAiTexts);
  }

  const TRY = [
    "마노로 쿠팡 열어서 ‘물티슈 100매’ 검색하고, 로켓배송 중 100매당 제일 싼 걸 장바구니에 담아 줘. 결제는 내가 승인할게.",
    "배민에서 지난번 시킨 가게 다시 주문 화면까지만 가 줘. 결제 직전에 멈춰.",
    "네이버 지도에서 집 근처 지금 문 연 약국 찾아서 이름이랑 전화번호만 알려 줘.",
  ];

  function renderTry() {
    const box = $("tryList");
    if (box.childElementCount) return;
    const multi = devicesList().length > 1;
    const items = multi ? TRY.concat(["거실폰에서 쿠팡 장바구니 확인하고, 안방폰에서는 날씨 앱 열어 줘."]) : TRY;
    for (const t of items) {
      box.append(
        el(
          "div",
          { class: "try-row" },
          el("span", { class: "try-text", text: "“" + t + "”" }),
          el("button", { type: "button", class: "small", "aria-label": "문장 복사", onclick: () => copyText(t, "복사했어요. AI 채팅에 붙여 넣으세요") }, svgIcon("i-copy")),
        ),
      );
    }
  }

  function renderHome() {
    const s = setupState();
    if (s.setupMode) setupSeen = true;
    else if (setupSeen && !celebrated) {
      celebrated = true;
      toast("준비 끝! 이제 AI에게 시켜 보세요 🎉");
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    $("dash").classList.toggle("hidden", s.setupMode);
    $("pauseWrap").classList.toggle("hidden", s.setupMode || !devicesList().length);
    $("tryCard").classList.toggle("hidden", s.setupMode || store.get("mano.tryHidden", "") === "1");
    if (!s.setupMode) renderStatus();
    renderSetup(s);
    renderTry();
  }

  // ------------------------------------------------------------ rendering: requests

  /** The phone reports results in English for the AI; say them plainly for the owner. */
  const RESULT_WORDS = [
    [/^Tapped [‘"“](.+?)[’"”]\.$/, (m) => "‘" + m[1] + "’ 버튼을 눌렀어요"],
    [/^Long-pressed [‘"“](.+?)[’"”]\.$/, (m) => "‘" + m[1] + "’ 버튼을 길게 눌렀어요"],
    [/^Tapped the approved spot\.$/, () => "승인한 자리를 눌렀어요"],
    [/^[‘"“](.+?)[’"”] is no longer on screen\. Nothing was done\.$/, (m) => "화면이 바뀌어 ‘" + m[1] + "’ 버튼이 없어요. 아무것도 하지 않았어요"],
    [/Another app is on screen now\. Nothing was done\./, () => "다른 앱이 떠 있어서 아무것도 하지 않았어요"],
    [/^The phone was offline when the owner approved\.$/, () => "승인할 때 공기계가 오프라인이었어요"],
    [/^Cancelled\.$/, () => "취소했어요"],
    [/^Pressed enter\.$/, () => "엔터를 눌렀어요"],
    [/^Swiped\.$/, () => "밀었어요"],
    [/^Opened\.$/, () => "열었어요"],
    [/^Typed (\d+) characters?\.$/, (m) => m[1] + "글자를 입력했어요"],
    [/^Done\.$/, () => "완료했어요"],
    [/^Failed\.$/, () => "실패했어요"],
  ];
  function friendlyResult(t) {
    const text = String(t || "").trim();
    for (const [re, fn] of RESULT_WORDS) {
      const m = re.exec(text);
      if (m) return fn(m);
    }
    return text;
  }

  function requestsSignature(reqs) {
    return reqs.map((r) => r.id + ":" + r.status + ":" + (r.result || "") + ":" + (r.answer || "")).join("|") + "#" + devicesList().length;
  }

  function renderRequests() {
    const box = $("requests");
    const reqs = state.requests || [];
    const pending = reqs.filter((r) => r.status === "pending");
    const past = reqs.filter((r) => r.status !== "pending").slice(0, 10);
    const s = setupState();
    $("requestsWrap").classList.toggle("urgent", pending.length > 0);
    $("requestsWrap").classList.toggle("hidden", s.setupMode && !pending.length);
    $("requestsCard").textContent = pending.length ? "승인 요청 " + pending.length + "건" : "승인 요청";
    const sig = requestsSignature(reqs);
    if (box.dataset.sig !== sig) {
      box.dataset.sig = sig;
      box.replaceChildren();
      for (const r of pending) box.append(renderRequest(r));
      if (!pending.length) {
        box.append(el("div", { class: "group empty" }, svgIcon("i-inbox"), "승인할 일이 없어요", el("span", { text: "AI가 결제·본인인증 직전에 멈추면 여기에 떠요." })));
      }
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
    }
    const hash = location.hash;
    if (hash.startsWith("#req-")) {
      const target = document.getElementById(hash.slice(1));
      if (target && !target.dataset.scrolled) {
        target.dataset.scrolled = "1";
        target.classList.add("flash");
        setTimeout(() => target.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
      }
    }
    tick();
  }

  function renderRequest(r) {
    const pending = r.status === "pending";
    const [statusText, statusClass] = STATUS[r.status] || [r.status, ""];
    const card = el("article", { class: "req " + (pending ? "pending" : "done"), id: "req-" + r.id });
    const cat = CATEGORY[r.kind === "question" ? "question" : r.category] || r.category || "요청";
    const top = el("header", { class: "req-top" }, el("span", { class: "pill " + (pending ? "warn" : statusClass), text: cat }));
    if (r.deviceName && devicesList().length > 1) top.append(el("span", { class: "req-device", text: r.deviceName }));
    top.append(
      pending
        ? el("span", { class: "countdown req-time", "data-expires": String(r.expires), text: left(r.expires) })
        : el("span", { class: "req-time muted", text: statusText + " · " + ago(r.created) }),
    );
    card.append(top);
    const info = el("div", { class: "req-info" });
    info.append(el("h3", { text: r.kind === "question" ? r.detail || r.title : r.title }));
    const amount = r.kind === "action" && r.category === "payment" ? /([0-9][0-9,]{2,})\s*원/.exec(r.title || "") : null;
    if (pending && amount) info.append(el("p", { class: "amount" }, el("span", { text: "버튼 금액" }), el("b", { text: amount[1] + "원" })));
    const facts = el("dl", { class: "facts" });
    const fact = (k, v) => v && facts.append(el("dt", { text: k }), el("dd", { text: v }));
    if (r.kind !== "question") {
      fact("앱", r.app);
      fact("이유", r.detail && r.detail !== r.title ? r.detail : "");
    }
    if (r.answer) fact("내 답", r.answer);
    if (r.result) fact("결과", friendlyResult(r.result));
    if (facts.childElementCount) info.append(facts);
    if (pending && r.kind === "action") info.append(el("p", { class: "risk" }, svgIcon("i-warn"), el("span", { text: RISK[r.category] || "승인하면 공기계가 바로 이 버튼을 눌러요." })));

    if (r.hasShot && pending) {
      card.append(
        el(
          "figure",
          { class: "evidence" },
          el(
            "button",
            { type: "button", class: "shot-btn", "aria-label": "공기계 화면 크게 보기", onclick: () => showShot(r.id) },
            el("img", { class: "shot", src: "/owner/api/requests/" + r.id + "/shot", alt: "요청 당시 공기계 화면" }),
          ),
          el("figcaption", { text: "빨간 상자가 AI가 누르려는 곳 · 누르면 크게" }),
        ),
      );
    } else if (r.hasShot) {
      info.append(el("a", { class: "shot-link", href: "/owner/api/requests/" + r.id + "/shot", target: "_blank", text: "당시 화면 보기" }));
    }
    card.append(info);

    if (pending && r.kind === "action") {
      const actions = el("div", { class: "actions" });
      const deny = el("button", { type: "button", class: "secondary", text: "거절" });
      const approve = el("button", { type: "button", class: "primary", text: APPROVE_LABEL[r.category] || "승인" });
      const self = el("button", { type: "button", class: "text-btn", text: "AI 대신 내가 직접 할게요" });
      deny.addEventListener("click", () => decide(r.id, "deny", "", false, [deny, approve, self]));
      approve.addEventListener("click", () => decide(r.id, "approve", "", false, [deny, approve, self]));
      self.addEventListener("click", () => {
        const targetId = r.deviceId || currentDevice()?.id;
        decide(r.id, "deny", "", true, [deny, approve, self]);
        if (targetId) selectDevice(targetId);
        location.hash = "#screen";
        if (targetId) setTimeout(() => refreshScreen(targetId), 100);
      });
      actions.append(deny, approve, self);
      card.append(actions);
    } else if (pending && r.kind === "question") {
      const input = el("input", { type: "text", placeholder: "답변 입력 (예: 인증번호)", autocomplete: "off", inputmode: "text", "aria-label": "답변" });
      const send = () => decide(r.id, "answer", input.value);
      input.addEventListener("keydown", (e) => e.key === "Enter" && send());
      if ((r.options || []).length) {
        const opts = el("div", { class: "options" });
        for (const o of r.options) opts.append(el("button", { type: "button", text: o, onclick: () => decide(r.id, "answer", o) }));
        card.append(opts);
      }
      card.append(
        el(
          "div",
          { class: "answer-row" },
          input,
          el("button", { type: "button", class: "primary", text: "보내기", onclick: send }),
        ),
        el("button", { type: "button", class: "text-btn", text: "답하지 않고 넘기기", onclick: () => decide(r.id, "deny") }),
      );
    }
    return card;
  }

  /** The evidence at full size; a tap anywhere (or Esc) closes it. */
  function showShot(id) {
    const src = "/owner/api/requests/" + id + "/shot";
    const dlg = el("dialog", { class: "shot-view", "aria-label": "공기계 화면" }, el("img", { src, alt: "요청 당시 공기계 화면" }));
    if (typeof dlg.showModal !== "function") return void window.open(src, "_blank");
    dlg.addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  async function decide(id, decision, answer, quiet, buttons) {
    if (decision === "answer" && !String(answer || "").trim()) return toast("답변을 입력해 주세요");
    const body = decision === "answer" ? { decision: "answer", answer: answer || "" } : { decision };
    (buttons || []).forEach((b) => (b.disabled = true));
    const r = await api("requests/" + id, body);
    if (r.error) {
      (buttons || []).forEach((b) => (b.disabled = false));
      toast(r.error === "already_decided" ? "이미 처리된 요청이에요" : "처리하지 못했어요: " + r.error);
    } else if (!quiet) {
      toast(decision === "approve" ? (r.status === "failed" ? "공기계가 오프라인이라 진행하지 못했어요" : "승인했어요 — 공기계가 진행해요") : decision === "deny" ? "거절했어요" : "답변을 보냈어요");
    }
    refresh();
  }

  // ------------------------------------------------------------ rendering: activity

  const KEY_WORDS = { back: "뒤로", home: "홈", recents: "최근 앱", notifications: "알림", enter: "엔터" };
  const DIR_WORDS = { up: "위로", down: "아래로", left: "왼쪽으로", right: "오른쪽으로" };
  const OUTCOME = {
    ok: ["", ""],
    APPROVAL_REQUIRED: ["승인 요청", "warn"],
    BLOCKED: ["차단", "bad"],
    PAUSED: ["일시정지라 안 함", "warn"],
    OFFLINE: ["오프라인", "bad"],
    LOCKED: ["화면 잠김", "bad"],
    SCREEN_LOCKED: ["화면 잠김", "bad"],
    STALE: ["화면이 바뀜", "warn"],
    NOT_FOUND: ["못 찾음", "bad"],
    TIMEOUT: ["응답 없음", "bad"],
    FAILED: ["실패", "bad"],
    INVALID: ["잘못된 요청", "bad"],
    UNSUPPORTED: ["지원 안 함", "bad"],
    NOT_INPUT: ["입력칸 아님", "bad"],
    NO_FOCUS: ["입력칸 없음", "bad"],
    error: ["실패", "bad"],
  };
  const DECISION_WORDS = { approved: "승인 요청을 승인함", denied: "승인 요청을 거절함", failed: "승인했지만 공기계가 오프라인이었음" };

  /** Log lines are short technical summaries ("tap #3 → ok"); say them in plain words. */
  function friendlyLog(l) {
    const s = String(l.summary || "");
    let m;
    if ((m = /^approval \S+ → (\w+)$/.exec(s))) return [DECISION_WORDS[m[1]] || "승인 요청 · " + m[1], m[1] === "failed" ? "bad" : ""];
    if ((m = /^answer \S+ → (\w+)$/.exec(s))) return [m[1] === "answered" ? "AI 질문에 답함" : "AI 질문 넘김", ""];
    if ((m = /^approved action \S+ → (\w+)$/.exec(s))) return [m[1] === "done" ? "승인한 동작 실행 완료" : "승인한 동작 실패", m[1] === "done" ? "" : "bad"];
    if (/^AI paused from console$/.test(s)) return ["관리 페이지에서 AI 일시정지", "warn"];
    if (/^AI resumed from console$/.test(s)) return ["관리 페이지에서 AI 다시 허용", ""];
    const arrow = s.lastIndexOf(" → ");
    const what = arrow >= 0 ? s.slice(0, arrow) : s;
    const outcome = arrow >= 0 ? s.slice(arrow + 3) : "ok";
    let text = what;
    if ((m = /^tap #(\d+)$/.exec(what))) text = "누르기 · " + m[1] + "번";
    else if ((m = /^tap \((-?\d+),(-?\d+)\)$/.exec(what))) text = "누르기 · 좌표 " + m[1] + "," + m[2];
    else if ((m = /^type \((\d+) chars\)$/.exec(what))) text = "입력 · " + m[1] + "글자";
    else if ((m = /^type "(.*)"$/.exec(what))) text = "입력 · “" + m[1] + "”";
    else if ((m = /^open (.+)$/.exec(what))) text = "열기 · " + m[1];
    else if ((m = /^key (\w+)$/.exec(what))) text = "키 · " + (KEY_WORDS[m[1]] || m[1]);
    else if ((m = /^scroll (\w+)$/.exec(what))) text = "스크롤 · " + (DIR_WORDS[m[1]] || m[1]);
    else if (/^swipe$/.test(what)) text = "밀기";
    else if (/^screen$/.test(what)) text = "화면 보기";
    else if (/^status$/.test(what)) text = "상태 확인";
    else if (/^wait$/.test(what)) text = "기다리기";
    else if (/^apps$/.test(what)) text = "앱 목록 보기";
    const [word, tone] = OUTCOME[outcome] || [outcome, "bad"];
    return [text + (word ? " — " + word : ""), tone];
  }

  let logExpanded = false;
  function renderLog() {
    const box = $("log");
    const logs = state.logs || [];
    const multi = devicesList().length > 1;
    $("logWrap").classList.toggle("hidden", !logs.length && setupState().setupMode);
    const sig = (logs[0] ? logs[0].ts + ":" + logs.length : "0") + (logExpanded ? "+" : "") + (multi ? "m" : "");
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.replaceChildren();
    const shown = logExpanded ? logs : logs.slice(0, 12);
    for (const l of shown) {
      const [text, tone] = friendlyLog(l);
      const t = new Date(l.ts);
      const line = el("div", { class: "log-row" });
      line.append(
        el("span", { class: "t", text: t.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }) }),
        el("span", { class: "who " + l.origin, text: l.origin === "agent" ? "AI" : "나" }),
      );
      const summary = el("span", { class: "what " + tone });
      if (multi && l.deviceName) summary.append(el("span", { class: "dev-tag", text: l.deviceName }));
      summary.append(text);
      line.append(summary);
      box.append(line);
    }
    if (!logs.length) box.append(el("p", { class: "empty small", text: "아직 기록이 없어요. AI가 공기계를 쓰면 여기에 떠요." }));
    if (logs.length > 12) {
      box.append(
        el("button", {
          type: "button",
          class: "cell more-cell",
          text: logExpanded ? "접기" : "더 보기 (" + (logs.length - 12) + ")",
          onclick: () => {
            logExpanded = !logExpanded;
            renderLog();
          },
        }),
      );
    }
  }

  // ------------------------------------------------------------ rendering: live screen

  function makeLiveCard(dev) {
    const id = dev.id;
    const pill = el("span", { class: "pill" });
    const nameEl = el("b", {});
    const subEl = el("div", { class: "live-card-sub" });
    const img = el("img", { class: "screen", alt: (dev.name || "공기계") + " 화면", draggable: "false" });
    const overlay = el("div", { class: "screen-overlay" });
    const wrap = el("div", { class: "screen-wrap" }, img, overlay);
    const info = el("p", { class: "footnote tc flush" });
    const typeInput = el("input", { type: "text", placeholder: "보낼 글자 (먼저 입력칸을 탭)", autocomplete: "off", "aria-label": "공기계에 입력할 글자" });
    const card = { id, root: null, pill, nameEl, subEl, wrap, img, overlay, info, size: null, online: dev.online };

    // Tap where the owner taps; drag to swipe; hold to long-press.
    let start = null;
    img.addEventListener("pointerdown", (ev) => {
      if (!card.size) return;
      img.setPointerCapture(ev.pointerId);
      start = { x: ev.clientX, y: ev.clientY, t: Date.now() };
      ev.preventDefault();
    });
    img.addEventListener("pointercancel", () => (start = null));
    img.addEventListener("pointerup", async (ev) => {
      if (!start || !card.size) return;
      const s0 = start;
      start = null;
      const rect = img.getBoundingClientRect();
      const toPhone = (cx, cy) => ({
        x: Math.round(Math.min(Math.max((cx - rect.left) / rect.width, 0), 1) * card.size.w),
        y: Math.round(Math.min(Math.max((cy - rect.top) / rect.height, 0), 1) * card.size.h),
      });
      const a = toPhone(s0.x, s0.y);
      const dist = Math.hypot(ev.clientX - s0.x, ev.clientY - s0.y);
      const held = Date.now() - s0.t;
      const mark = el("span", { class: "tapmark" + (dist > 18 ? " swipe" : "") });
      mark.style.left = ev.clientX - rect.left + "px";
      mark.style.top = ev.clientY - rect.top + "px";
      wrap.append(mark);
      setTimeout(() => mark.remove(), 900);
      if (dist > 18) {
        const b = toPhone(ev.clientX, ev.clientY);
        await control(id, "swipe", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, duration: Math.min(Math.max(held, 150), 900) });
      } else {
        await control(id, "tap", held > 550 ? { x: a.x, y: a.y, long: true } : { x: a.x, y: a.y });
      }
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
    const sendText = async () => {
      if (!typeInput.value) return toast("보낼 글자를 써 주세요");
      const r = await control(id, "type", { text: typeInput.value });
      if (r && r.ok) typeInput.value = "";
      afterAction(id);
    };
    typeInput.addEventListener("keydown", (e) => e.key === "Enter" && sendText());

    card.root = el(
      "div",
      { class: "live-card", id: "live-" + id },
      el(
        "div",
        { class: "live-card-head" },
        el("div", { class: "live-card-id" }, el("div", { class: "live-card-title" }, pill, nameEl), subEl),
        el("button", { type: "button", class: "small", "aria-label": "화면 새로고침", onclick: () => refreshScreen(id) }, svgIcon("i-refresh"), "새로고침"),
      ),
      el(
        "div",
        { class: "live" },
        wrap,
        info,
        el("div", { class: "keys" }, keyBtn("뒤로", "back"), keyBtn("홈", "home"), keyBtn("최근 앱", "recents"), scrollBtn("위로 ↑", "up"), scrollBtn("아래로 ↓", "down"), keyBtn("엔터", "enter")),
        el("div", { class: "typebar" }, typeInput, el("button", { type: "button", class: "primary", text: "입력", onclick: sendText })),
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
    $("screenTitle").textContent = list.length > 1 ? "화면 (" + list.length + "대)" : "화면";
    const activeIds = new Set(list.map((d) => d.id));
    for (const [id, card] of [...liveCards.entries()]) {
      if (!activeIds.has(id)) {
        card.root.remove();
        liveCards.delete(id);
      }
    }
    if (!list.length) {
      grid.replaceChildren(el("div", { class: "group empty" }, svgIcon("i-phone"), "연결된 공기계가 없어요", el("a", { href: "#connect", text: "연결 탭에서 공기계 추가하기" })));
      return;
    }
    if (grid.firstElementChild && grid.firstElementChild.classList.contains("empty")) grid.replaceChildren();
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
      if (dev.online && ph.app && (ph.app.label || ph.app.pkg)) bits.push(ph.app.label || ph.app.pkg);
      if (!dev.online) bits.push("마지막 연결 " + ago(dev.lastSeen));
      card.subEl.textContent = bits.join(" · ");
      card.root.classList.toggle("offline", !dev.online);
      const wasOnline = card.online;
      card.online = dev.online;
      if (!dev.online) setOverlay(card, "오프라인이에요\n전원·와이파이·접근성을 확인해 주세요");
      else if (!card.img.getAttribute("src") && !card.loading) setOverlay(card, "‘새로고침’을 누르면\n공기계 화면이 보여요");
      else if (!card.loading) setOverlay(card, "");
      if (dev.online && !wasOnline && location.hash === "#screen") refreshScreen(dev.id);
    }
  }

  function setOverlay(card, text) {
    card.overlay.textContent = text;
    card.wrap.classList.toggle("has-overlay", !!text);
  }

  async function control(deviceId, action, args) {
    if (!deviceId || busyDevices.has(deviceId)) return null;
    busyDevices.add(deviceId);
    try {
      const r = await api("control", { deviceId, action, args: args || {} });
      if (!r.ok) toast(friendlyError(r));
      return r;
    } finally {
      busyDevices.delete(deviceId);
    }
  }

  function friendlyError(r) {
    const code = r.code || "";
    if (code === "OFFLINE") return "공기계가 오프라인이에요";
    if (code === "TIMEOUT") return "공기계가 응답하지 않아요";
    if (code === "LOCKED" || code === "SCREEN_LOCKED") return "공기계 화면이 잠겨 있어요";
    if (code === "NO_FOCUS" || code === "NOT_INPUT") return "먼저 화면에서 입력칸을 눌러 주세요";
    return r.error || code || "실패했어요";
  }

  async function refreshScreen(deviceId) {
    const id = deviceId || currentDevice()?.id;
    const card = id && liveCards.get(id);
    if (!card) return;
    const dev = devicesList().find((d) => d.id === id);
    if (dev && !dev.online) return;
    card.loading = true;
    card.wrap.classList.add("loading");
    if (!card.img.getAttribute("src")) setOverlay(card, "화면을 불러오는 중…");
    const r = await control(id, "screen", { screenshot: true });
    card.loading = false;
    card.wrap.classList.remove("loading");
    if (!r || !r.ok) {
      if (!card.img.getAttribute("src")) setOverlay(card, "화면을 불러오지 못했어요\n‘새로고침’을 다시 눌러 주세요");
      return;
    }
    const d = r.data || {};
    card.size = { w: d.w, h: d.h };
    if (d.shot) {
      card.img.src = "data:image/jpeg;base64," + d.shot;
      setOverlay(card, "");
    } else {
      card.img.removeAttribute("src");
      setOverlay(card, "스크린샷은 안드로이드 11 이상에서만 보여요");
    }
    const app = d.app ? d.app.label || d.app.pkg : "";
    card.info.textContent = (app ? app + " · " : "") + new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + " 기준";
  }

  function refreshAllScreens(onlyEmpty) {
    for (const dev of devicesList()) {
      if (!dev.online) continue;
      const card = liveCards.get(dev.id);
      if (onlyEmpty && card && card.img.getAttribute("src")) continue;
      refreshScreen(dev.id);
    }
  }

  function afterAction(deviceId) {
    setTimeout(() => refreshScreen(deviceId), 700);
  }

  // ------------------------------------------------------------ rendering: connect

  async function renameDevice(d) {
    const next = await sheet({ title: "공기계 이름 바꾸기", body: "AI에게 ‘거실폰에서 ~해 줘’처럼 부를 이름이에요.", input: { value: d.name || "", max: 40, placeholder: "예: 거실폰" }, okText: "저장" });
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed) return toast("이름을 입력해 주세요");
    const r = await api("devices/" + d.id + "/rename", { name: trimmed });
    if (r.error) toast("이름을 바꾸지 못했어요");
    else {
      toast("이름을 ‘" + r.name + "’(으)로 바꿨어요");
      refresh();
    }
  }

  async function unpairDevice(d) {
    const ok = await sheet({ title: "‘" + d.name + "’ 연결을 해제할까요?", body: "AI가 더 이상 이 폰을 쓸 수 없어요. 다시 쓰려면 QR로 연결해야 해요.", okText: "해제", danger: true });
    if (!ok) return;
    const r = await api("unpair", { deviceId: d.id });
    if (r.error) toast("해제하지 못했어요");
    else {
      toast("‘" + d.name + "’ 연결을 해제했어요");
      refresh();
    }
  }

  function renderDevices() {
    const list = devicesList();
    const cur = currentDevice();
    $("deviceCount").textContent = list.length ? list.length + "대" : "";
    const box = $("deviceList");
    box.classList.toggle("hidden", !list.length);
    box.replaceChildren();
    for (const dev of list) {
      const d = dev.info || {};
      const model = [d.manufacturer, d.model].filter(Boolean).join(" ").trim();
      const ph = dev.phone || {};
      const bits = [];
      if (model && model !== dev.name) bits.push(model);
      if (dev.online) {
        if (typeof ph.battery === "number") bits.push("배터리 " + ph.battery + "%");
      } else bits.push(dev.lastSeen ? "마지막 연결 " + ago(dev.lastSeen) : "접근성 권한을 기다리는 중");
      const tone = dev.online ? "ok" : dev.lastSeen ? "bad" : "warn";
      const row = el(
        "div",
        { class: "device-row" + (list.length > 1 && cur && cur.id === dev.id ? " selected" : "") },
        el("span", { class: "dev-dot " + tone }),
        el(
          "button",
          { type: "button", class: "cell-text device-pick", onclick: () => selectDevice(dev.id) },
          el("b", { text: dev.name || "공기계" }),
          el("span", { text: bits.join(" · ") }),
        ),
        el(
          "div",
          { class: "device-actions" },
          el("button", { type: "button", class: "small", text: "이름", onclick: () => renameDevice(dev) }),
          el("button", { type: "button", class: "small bad", text: "해제", onclick: () => unpairDevice(dev) }),
        ),
      );
      box.append(row);
    }
  }

  let addOpen = false;
  function renderAddPhone() {
    const box = $("addPhone");
    const list = devicesList();
    const mode = pair ? "qr:" + pair.url : addOpen || !list.length ? "start" : "closed";
    if (box.dataset.mode === mode) return;
    box.dataset.mode = mode;
    box.replaceChildren();
    box.classList.toggle("pad", mode !== "closed");
    if (mode === "closed") {
      box.append(
        el(
          "button",
          {
            type: "button",
            class: "cell add-cell",
            onclick: () => {
              addOpen = true;
              renderAddPhone();
            },
          },
          el("span", { class: "tile blue" }, svgIcon("i-plus")),
          el("span", { class: "cell-text" }, el("b", { text: "공기계 추가" }), el("span", { text: "한 계정에 최대 10대 · QR로 연결" })),
          svgIcon("i-chev", "chev"),
        ),
      );
      return;
    }
    if (mode.startsWith("qr:")) box.append(pairPanel());
    else box.append(pairStart(false));
  }

  function renderAgent() {
    const list = devicesList();
    const dev = currentDevice();
    $("aiScopeBar").classList.toggle("hidden", !dev);
    if (dev) {
      $("btnScopeDevice").textContent = dev.name + " 전용";
      $("btnScopeDevice").classList.toggle("active", aiScope === "device");
      $("btnScopeAccount").classList.toggle("active", aiScope !== "device");
    }
    const { scope } = activeAgent();
    $("aiScopeLabel").textContent = scope === "device" && dev ? dev.name + " 전용" : list.length > 1 ? "전체 폰 통합" : "";
    $("aiScopeHint").textContent =
      scope === "device" && dev
        ? "‘" + dev.name + "’만 조작하는 전용 주소예요. 폰마다 다른 AI에 연결할 때 좋아요."
        : list.length > 1
          ? "연결된 모든 공기계(" + list.map((d) => d.name).join(", ") + ")를 폰 이름으로 골라 조작하는 통합 주소예요."
          : "쓰는 AI를 고르고 안내대로 붙여 넣으세요.";
    const box = $("aiConnect");
    if (!box.classList.contains("ai-connect")) buildAiConnect(box);
    else refreshAiTexts(box);
    $("btnRotate").textContent = scope === "device" && dev ? "‘" + dev.name + "’ 전용 주소·토큰 새로 만들기" : "통합 주소·토큰 새로 만들기 (기존 연결 끊기)";
  }

  function renderNotify() {
    const box = $("notifyBox");
    const key = [thisDeviceSubscribed(), state.push.subscriptions.length, state.ntfy.topic || "", !!installPrompt].join("|");
    if (box.dataset.key !== key) {
      box.dataset.key = key;
      box.replaceChildren(notifyPanel(false));
    }
    if (document.activeElement !== $("ntfyTopic")) $("ntfyTopic").value = state.ntfy.topic || "";
  }

  function renderAccount() {
    const name = state.account && state.account.username;
    $("whoami").textContent = name ? "@" + name : "";
    $("accountInfo").textContent = name ? "@" + name : "—";
  }

  function render() {
    renderTop();
    renderPhoneBar();
    renderHome();
    renderRequests();
    renderLog();
    renderLiveGrid();
    renderDevices();
    renderAddPhone();
    renderAgent();
    renderNotify();
    renderAccount();
    $("version").textContent = "server v" + state.version;
  }

  // ------------------------------------------------------------ refresh loop

  function celebrate(prev) {
    const list = devicesList();
    if (pair) {
      const fresh = list.find((d) => !pair.knownIds.has(d.id));
      if (fresh) {
        pair = null;
        addOpen = false;
        selectedDeviceId = fresh.id;
        store.set("mano.selectedDevice", fresh.id);
        toast("‘" + fresh.name + "’이(가) 연결됐어요! 이제 공기계에서 접근성 권한을 켜 주세요");
      } else if (Date.now() > pair.expires + 1000) {
        pair = null;
        toast("QR이 만료됐어요. 다시 만들어 주세요");
      }
    }
    const online = new Set(list.filter((d) => d.online).map((d) => d.id));
    if (seenOnline) {
      for (const d of list) if (online.has(d.id) && !seenOnline.has(d.id) && !prev.has(d.id)) toast("‘" + d.name + "’ 준비 완료 ✓ AI가 이 폰을 쓸 수 있어요");
    }
    seenOnline = new Set([...(seenOnline || []), ...online]);
    const aiSeen = state.ai && state.ai.firstSeen;
    if (lastAiSeen === null && aiSeen) toast("AI가 연결됐어요 🎉");
    lastAiSeen = aiSeen || null;
  }

  async function refresh() {
    try {
      const prevOnline = new Set(devicesList().filter((d) => d.lastSeen > 0 || d.online).map((d) => d.id));
      state = await api("state");
      if (firstLoad) seenOnline = new Set(devicesList().filter((d) => d.online || d.lastSeen > 0).map((d) => d.id));
      celebrate(prevOnline);
      render();
      if (firstLoad) {
        firstLoad = false;
        if (location.hash === "#screen") refreshAllScreens(true);
      }
    } catch (e) {
      console.warn(e);
    }
    schedulePoll();
  }

  function schedulePoll(ms) {
    clearTimeout(pollTimer);
    let wait = ms;
    if (!wait) {
      const s = state ? setupState() : null;
      const waiting = pair || (s && s.setupMode && (s.phone === "waiting" || s.phone === "done"));
      wait = waiting ? 2000 : 4000;
    }
    pollTimer = setTimeout(() => {
      if (!document.hidden) refresh();
      else schedulePoll();
    }, wait);
  }

  /** Countdowns tick every second without a refresh. */
  function tick() {
    document.querySelectorAll("[data-expires]").forEach((n) => {
      const exp = Number(n.dataset.expires);
      const remain = exp - Date.now();
      n.textContent = remain > 0 ? (n.classList.contains("req-time") ? "남은 시간 " : "") + left(exp) : "만료됨";
      n.classList.toggle("urgent", remain > 0 && remain < 60000);
    });
  }
  setInterval(tick, 1000);

  // ------------------------------------------------------------ tabs

  const TABS = ["home", "screen", "connect", "settings"];
  function showTab() {
    const h = location.hash.slice(1);
    const tab = TABS.includes(h) ? h : "home";
    document.querySelectorAll("section.tab").forEach((sec) => sec.classList.toggle("hidden", sec.dataset.tab !== tab));
    document.querySelectorAll(".tabbar a").forEach((a) => {
      a.classList.toggle("active", a.dataset.go === tab);
      if (a.dataset.go === tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    const main = document.querySelector("main");
    if (main) main.classList.toggle("wide", tab === "screen" && devicesList().length > 1);
    if (TABS.includes(h)) window.scrollTo(0, 0);
    if (tab === "screen" && state) refreshAllScreens(true);
  }
  window.addEventListener("hashchange", () => {
    showTab();
    if (location.hash.startsWith("#req-")) refresh();
  });

  // ------------------------------------------------------------ static controls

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
    const multi = devicesList().length > 1;
    const on = e.target.checked;
    await api("pause", multi && dev ? { paused: on, deviceId: dev.id } : { paused: on });
    toast(multi && dev ? "‘" + dev.name + "’ " + (on ? "AI 조작을 멈췄어요" : "AI 조작을 다시 허용했어요") : on ? "AI 조작을 멈췄어요" : "AI 조작을 다시 허용했어요");
    refresh();
  });

  $("btnTryHide").addEventListener("click", () => {
    store.set("mano.tryHidden", "1");
    $("tryCard").classList.add("hidden");
  });

  const setScope = (s) => {
    aiScope = s;
    store.set("mano.aiScope", s);
    if (state) render();
  };
  $("btnScopeDevice").addEventListener("click", () => setScope("device"));
  $("btnScopeAccount").addEventListener("click", () => setScope("account"));

  $("btnRotate").addEventListener("click", async () => {
    const { scope, dev } = activeAgent();
    const label = scope === "device" && dev ? "‘" + dev.name + "’ 전용" : "통합";
    const ok = await sheet({ title: label + " 주소를 새로 만들까요?", body: "지금 AI에 등록한 주소와 토큰은 더 이상 작동하지 않아요. 새 주소를 AI에 다시 붙여 넣어야 해요.", okText: "새로 만들기", danger: true });
    if (!ok) return;
    if (scope === "device" && dev) await api("devices/" + dev.id + "/agent-token", {});
    else await api("agent-token", {});
    toast("새 주소를 만들었어요. AI 커넥터 주소를 바꿔 주세요");
    refresh();
  });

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
    const ok = await sheet({ title: "정말 계정과 모든 데이터를 지울까요?", body: "공기계 연결, AI 주소, 기록이 모두 사라지고 되돌릴 수 없어요.", okText: "모두 삭제", danger: true });
    if (!ok) return;
    const res = await fetch("/owner/api/delete-account", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Sonbal": "1" },
      body: JSON.stringify({ password: $("delPw").value }),
    });
    if (res.ok) location.href = "/account/delete?done=1";
    else toast(res.status === 403 ? "비밀번호가 맞지 않아요" : "삭제하지 못했어요");
  });

  $("btnLoginQr").addEventListener("click", async () => {
    const r = await api("login-link", {});
    if (r.error) return toast("만들지 못했어요");
    $("loginQr").src = "/owner/api/qr?text=" + encodeURIComponent(r.url);
    $("loginBox").classList.remove("hidden");
  });

  $("btnNtfyGen").addEventListener("click", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    $("ntfyTopic").value = "mano_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  });
  $("btnNtfySave").addEventListener("click", async () => {
    const r = await api("ntfy", { topic: $("ntfyTopic").value.trim() });
    toast(r.error ? "토픽은 영문·숫자 12~64자로 해 주세요" : r.topic ? "저장했어요. ntfy 앱에서 이 토픽을 구독하세요" : "ntfy 알림을 껐어요");
    refresh();
  });

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    if (state) render();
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

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });

  showTab();
  checkThisPush();
  refresh();
})();
