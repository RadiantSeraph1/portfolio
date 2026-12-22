// Small helpers. Every page works without this file; it only makes forms quicker to use.
const pesewas = (s) => { const v = String(s).replace(/[,\s]/g, ""); return /^\d+(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : 0; };
const cedis = (n) => "GHS " + (n / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function sums(form) {
  let total = 0;
  form.querySelectorAll(".item-row").forEach((r) => (total += (Number(r.querySelector("[name=item_qty]").value) || 0) * pesewas(r.querySelector("[name=item_unit]").value)));
  const items = form.querySelector("[data-rows=items] [data-total]");
  if (items) items.textContent = "Total " + cedis(total);
  const plan = form.querySelector("[data-rows=stages] [data-total]");
  if (!plan) return;
  let due = 0;
  form.querySelectorAll("[name=stage_amount]").forEach((i) => (due += pesewas(i.value)));
  plan.textContent = due === total ? "Matches the total" : due < total ? cedis(total - due) + " still to place" : cedis(due - total) + " too much";
  plan.classList.toggle("off", due !== total);
}
document.querySelectorAll("form").forEach((form) => {
  if (form.querySelector("[data-rows]")) { sums(form); form.addEventListener("input", () => sums(form)); }
  if (form.method !== "post" || "native" in form.dataset) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const ask = form.dataset.confirm;
    if (ask && !confirm(ask)) return;
    const data = new FormData(form, e.submitter), buttons = form.querySelectorAll("button");
    buttons.forEach((b) => (b.disabled = true));
    let out;
    const picked = form.querySelector("input[type=file]"), file = picked?.files[0];
    if (picked) data.delete(picked.name);
    try {
      if (file) {
        // The file goes up on its own, as the whole request, so the server can stream it to storage.
        out = await (await fetch(form.dataset.upload, { method: "POST", body: file, headers: { "X-Form": "1", "X-File-Name": encodeURIComponent(file.name) } })).json();
        data.set("uploaded", file.name);
      }
      if (!out?.error && (!file || form.getAttribute("action") !== form.dataset.upload)) out = await (await fetch(form.action, { method: "POST", body: data, headers: { "X-Form": "1" } })).json();
    }
    catch { out = { error: "No answer from the server. Check your connection, then reload to see whether it went through." }; }
    if (out.to) {
      const to = new URL(out.to, location.href);
      if (to.pathname + to.search === location.pathname + location.search) { history.replaceState(null, "", to); return location.reload(); }
      return location.assign(to);
    }
    // Errors appear in place, so nothing typed is lost.
    buttons.forEach((b) => (b.disabled = false));
    form.querySelector(":scope > .flash")?.remove();
    const p = Object.assign(document.createElement("p"), { className: "flash bad", textContent: out.error });
    p.setAttribute("role", "alert");
    form.prepend(p);
    p.scrollIntoView({ block: "center" });
  });
});
// Coming back with the back button restores the page as it was left, disabled buttons included.
addEventListener("pageshow", (e) => e.persisted && document.querySelectorAll("button[disabled]").forEach((b) => (b.disabled = false)));

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.matches("[data-add]")) {
    const box = b.closest("[data-rows]"), rows = box.querySelectorAll(".edit-row"), copy = rows[rows.length - 1].cloneNode(true);
    copy.querySelectorAll("input").forEach((i) => (i.value = i.name === "item_qty" ? "1" : ""));
    rows[rows.length - 1].after(copy);
    copy.querySelector("input").focus();
    sums(b.form);
  }
  if (b.matches("[data-remove]")) {
    const row = b.closest(".edit-row"), form = b.form;
    if (row.parentElement.querySelectorAll(".edit-row").length > 1) row.remove(); else row.querySelectorAll("input").forEach((i) => (i.value = i.name === "item_qty" ? "1" : ""));
    sums(form);
  }
  if (b.matches("[data-copy]")) { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; }
  if (b.matches("[data-push]")) turnOnPush(b);
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");

// Alerts. On iPhone these only exist once the app has been added to the Home Screen.
const push = document.querySelector("[data-push]");
if (push) {
  const say = (t) => (document.querySelector("[data-push-note]").textContent = t);
  const iPhone = /iPhone|iPad/.test(navigator.userAgent), installed = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  if (!("PushManager" in window)) {
    push.hidden = true;
    say(iPhone && !installed ? "Add this app to your Home Screen first: tap Share, then Add to Home Screen. Open it from there and come back to this page." : "This browser can't show alerts.");
  } else navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then((s) => { if (s) { push.textContent = "Alerts are on for this device"; push.disabled = true; } });
}
async function turnOnPush(b) {
  const say = (t) => (document.querySelector("[data-push-note]").textContent = t);
  if ((await Notification.requestPermission()) !== "granted") return say("Alerts are blocked. Allow them for this app in your device settings.");
  const key = Uint8Array.from(atob(b.dataset.push.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const res = await fetch("/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub) });
  b.textContent = res.ok ? "Alerts are on for this device" : "Try again";
  b.disabled = res.ok;
}
