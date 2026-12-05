// Fills in the operator and contact from /api/info, and handles the account deletion form.
(function () {
  const $ = (id) => document.getElementById(id);
  fetch("/api/info")
    .then((r) => r.json())
    .then((info) => {
      if (info.operator) document.querySelectorAll("[data-operator]").forEach((e) => (e.textContent = info.operator));
      if (info.contact) {
        document.querySelectorAll("[data-contact]").forEach((e) => {
          const a = document.createElement("a");
          a.href = "mailto:" + info.contact;
          a.textContent = info.contact;
          e.replaceChildren(a);
        });
      }
    })
    .catch(() => {});

  const form = $("delForm");
  if (!form) return;
  const q = new URLSearchParams(location.search);
  if (q.get("done")) {
    $("done").classList.remove("hidden");
    form.classList.add("hidden");
  }
  const messages = {
    wrong_password: "아이디나 비밀번호가 맞지 않아요.",
    too_many_attempts: "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.",
  };
  if (q.get("error")) {
    $("error").textContent = messages[q.get("error")] || "삭제하지 못했어요.";
    $("error").classList.remove("hidden");
  }
  form.addEventListener("submit", (e) => {
    if (!confirm("정말 계정과 모든 데이터를 지울까요? 되돌릴 수 없어요.")) e.preventDefault();
  });
  $("user").addEventListener("input", (e) => (e.target.value = e.target.value.toLowerCase()));
})();
