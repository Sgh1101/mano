(function () {
  const messages = {
    wrong_password: "비밀번호가 맞지 않아요.",
    too_many_attempts: "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.",
    not_configured: "서버 비밀번호(SETUP_PASSWORD)가 아직 설정되지 않았어요.",
    link_expired: "로그인 링크가 만료됐어요. 비밀번호로 로그인하거나 QR을 다시 만들어 주세요.",
  };
  const params = new URLSearchParams(location.search);
  const code = params.get("error");
  if (code) {
    const el = document.getElementById("error");
    el.textContent = messages[code] || "로그인하지 못했어요.";
    el.classList.remove("hidden");
  }
  fetch("/api/info")
    .then((r) => r.json())
    .then((info) => {
      if (!info.configured) {
        document.getElementById("notConfigured").classList.remove("hidden");
        document.getElementById("form").classList.add("hidden");
      }
    })
    .catch(() => {});
})();
