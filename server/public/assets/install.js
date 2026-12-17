// How this server offers the Android app: a Play listing, the APK at /mano.apk, or nothing yet.
// Fills in #playBtn, #apkBtn, #apkMissing and #apkChecking on the pairing and download pages.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const show = (id, on) => $(id) && $(id).classList.toggle("hidden", !on);

  async function check() {
    let info = {};
    try {
      info = await (await fetch("/api/info", { cache: "no-store" })).json();
    } catch (e) {
      /* offline: assume the APK route works */
    }
    let apk = false;
    try {
      // 200: bundled with this server; a redirect: the configured link answers; 404: not ready.
      const r = await fetch("/mano.apk", { method: "HEAD", redirect: "manual", cache: "no-store" });
      apk = r.ok || r.type === "opaqueredirect";
    } catch (e) {
      apk = true;
    }
    const play = typeof info.playUrl === "string" && /^https:\/\//.test(info.playUrl) ? info.playUrl : "";
    if (play && $("playBtn")) $("playBtn").href = play;
    show("apkChecking", false);
    show("playBtn", !!play);
    show("apkBtn", apk);
    if ($("apkBtn")) $("apkBtn").classList.toggle("primary", apk && !play);
    show("apkMissing", !apk && !play);
    show("apkTips", apk);
    if (info.contact && $("apkContact")) {
      const a = document.createElement("a");
      a.href = "mailto:" + info.contact;
      a.textContent = info.contact;
      $("apkContact").replaceChildren(a);
    }
    return { apk, play };
  }

  window.manoInstall = check();
})();
