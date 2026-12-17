(function () {
  const messages = {
    wrong_password: "아이디나 비밀번호가 맞지 않아요.",
    too_many_attempts: "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.",
    link_expired: "로그인 링크가 만료됐어요. 비밀번호로 로그인하거나 QR을 다시 만들어 주세요.",
    taken: "이미 있는 아이디예요. 다른 아이디를 골라 주세요.",
    bad_username: "아이디는 영어 소문자·숫자·_ 로 3~20자예요.",
    weak_password: "비밀번호는 8자 이상이어야 해요.",
    bad_code: "가입 코드가 맞지 않아요.",
    too_many_signups: "이 인터넷에서 오늘 가입을 너무 많이 했어요. 내일 다시 해 주세요.",
    mismatch: "비밀번호 확인이 달라요.",
    must_agree: "이용약관·개인정보처리방침 동의가 필요해요.",
  };
  const $ = (id) => document.getElementById(id);
  const signupErrors = ["taken", "bad_username", "weak_password", "bad_code", "too_many_signups", "must_agree"];

  function show(view) {
    const signup = view === "signup";
    $("signupView").classList.toggle("hidden", !signup);
    $("loginView").classList.toggle("hidden", signup);
    (signup ? $("suUser") : $("user")).focus();
  }
  function showError(box, code) {
    const el = $(box);
    el.textContent = messages[code] || "다시 시도해 주세요.";
    el.classList.remove("hidden");
  }

  const code = new URLSearchParams(location.search).get("error");
  const startSignup = location.hash === "#signup" || signupErrors.includes(code);
  show(startSignup ? "signup" : "login");
  if (code) showError(signupErrors.includes(code) ? "suError" : "error", code);

  $("toSignup").addEventListener("click", (e) => {
    e.preventDefault();
    history.replaceState(null, "", "/login#signup");
    show("signup");
  });
  $("toLogin").addEventListener("click", (e) => {
    e.preventDefault();
    history.replaceState(null, "", "/login");
    show("login");
  });
  // Show / hide the password while typing (a phone keyboard makes typos easy).
  document.querySelectorAll(".pw-toggle").forEach((btn) =>
    btn.addEventListener("click", () => {
      const input = $(btn.dataset.for);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.textContent = show ? "숨기기" : "보기";
      btn.setAttribute("aria-label", show ? "비밀번호 숨기기" : "비밀번호 보기");
      if (btn.dataset.for === "suPw") $("suPw2").type = input.type;
      input.focus();
    }),
  );
  $("suUser").addEventListener("input", (e) => (e.target.value = e.target.value.toLowerCase()));
  $("user").addEventListener("input", (e) => (e.target.value = e.target.value.toLowerCase()));
  // The browser shows this message itself and blocks sending while the two passwords differ.
  const matchCheck = () => $("suPw2").setCustomValidity($("suPw2").value && $("suPw").value !== $("suPw2").value ? messages.mismatch : "");
  $("suPw").addEventListener("input", matchCheck);
  $("suPw2").addEventListener("input", matchCheck);
  $("signupForm").addEventListener("submit", (e) => {
    if ($("suPw").value !== $("suPw2").value) {
      e.preventDefault();
      showError("suError", "mismatch");
    }
  });

  fetch("/api/info")
    .then((r) => r.json())
    .then((info) => {
      if (info.signupCode) $("codeRow").classList.remove("hidden");
    })
    .catch(() => {});
})();
