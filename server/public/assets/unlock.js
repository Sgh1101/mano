// The build that unlocks its own PIN lock screen: downloadable only after the owner accepts the warning.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const APK = "/mano-unlock.apk";
  let ready = false;
  const update = () => ($("get").disabled = !(ready && $("agree").checked));
  $("agree").addEventListener("change", update);
  $("get").addEventListener("click", () => (location.href = APK));
  fetch(APK, { method: "HEAD", cache: "no-store" })
    .then((r) => (ready = r.ok))
    .catch(() => {})
    .then(() => {
      $("missing").classList.toggle("hidden", ready);
      update();
    });
})();
