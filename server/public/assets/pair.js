// Pairing page, opened on the spare phone from the console's QR: install the app, then hand the
// one-time code to it through the sonbal:// link. install.js fills in the install buttons.
(function () {
  "use strict";
  const PACKAGE = "io.github.sgh1101.mano";
  const $ = (id) => document.getElementById(id);
  const code = decodeURIComponent(location.pathname.replace(/^\/p\//, "")).trim();
  const server = location.origin;
  const android = /Android/i.test(navigator.userAgent);

  if (!android) $("notAndroid").classList.remove("hidden");
  if (!code || !/^[A-Za-z0-9_-]{16,100}$/.test(code)) {
    $("expired").classList.remove("hidden");
    $("open").classList.add("hidden");
    $("link").closest(".copy").classList.add("hidden");
    return;
  }

  const query = "s=" + encodeURIComponent(server) + "&c=" + encodeURIComponent(code);
  const deepLink = "sonbal://pair?" + query;
  // Without the app installed, Chrome follows the fallback: back to step 1 of this page.
  const fallback = location.origin + location.pathname + "#install";
  const intentLink =
    "intent://pair?" + query + "#Intent;scheme=sonbal;package=" + PACKAGE +
    ";S.browser_fallback_url=" + encodeURIComponent(fallback) + ";end";

  $("open").href = android ? intentLink : deepLink;
  $("link").value = deepLink;
  $("copy").addEventListener("click", async () => {
    const input = $("link");
    try {
      await navigator.clipboard.writeText(input.value);
    } catch (e) {
      input.select();
      document.execCommand("copy");
    }
    $("copy").textContent = "복사됨";
  });
})();
