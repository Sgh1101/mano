(function () {
  "use strict";
  const PACKAGE = "io.github.sgh1101.sonbal";
  const code = decodeURIComponent(location.pathname.replace(/^\/p\//, "")).trim();
  const server = location.origin;

  if (!/Android/i.test(navigator.userAgent)) document.getElementById("notAndroid").classList.remove("hidden");
  if (!code || !/^[A-Za-z0-9_-]{16,100}$/.test(code)) {
    document.getElementById("expired").classList.remove("hidden");
    return;
  }

  const query = "s=" + encodeURIComponent(server) + "&c=" + encodeURIComponent(code);
  const deepLink = "sonbal://pair?" + query;
  const fallback = location.origin + location.pathname + "#install";
  const intentLink =
    "intent://pair?" + query + "#Intent;scheme=sonbal;package=" + PACKAGE +
    ";S.browser_fallback_url=" + encodeURIComponent(fallback) + ";end";

  const open = document.getElementById("open");
  open.href = /Android/i.test(navigator.userAgent) ? intentLink : deepLink;
  document.getElementById("link").value = deepLink;
  document.getElementById("copy").addEventListener("click", async () => {
    const input = document.getElementById("link");
    try {
      await navigator.clipboard.writeText(input.value);
    } catch (e) {
      input.select();
      document.execCommand("copy");
    }
    document.getElementById("copy").textContent = "복사됨";
  });

  fetch("/api/info")
    .then((r) => r.json())
    .then((info) => {
      const a = document.getElementById("apk");
      if (info.apkUrl) a.href = info.apkUrl;
      else a.classList.add("hidden");
    })
    .catch(() => {});
})();
