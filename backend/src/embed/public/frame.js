// The page inside the partner's iframe. It talks to its parent by postMessage and to nobody else.
//  1. It tells each allowed parent origin it is ready (a message to an origin that is not the real parent is dropped by the browser).
//  2. It accepts ONE kind of message, and only from window.parent AND from an allowed origin.
//  3. It trades the partner's signed token for a session at /embed/session, then polls /embed/run-status with the session.
// The token is held in memory only; nothing is written to storage or to the URL.
(() => {
  const parents = JSON.parse(document.body.dataset.parents || "[]");
  const widget = document.getElementById("w");
  let parentOrigin = null;
  let session = null;
  let timer = null;

  const post = (msg) => {
    if (parentOrigin) window.parent.postMessage(msg, parentOrigin);
  };
  document.body.style.margin = "0"; // CSSOM, so the page needs no inline style and the CSP stays strict
  // The element's own height, not scrollHeight: inside an iframe scrollHeight never drops below the iframe's height.
  const resize = () => post({ type: "autoflow:resize", height: Math.ceil(widget.getBoundingClientRect().height) });

  async function poll() {
    try {
      const res = await fetch("/embed/run-status", { headers: { authorization: `Bearer ${session}` }, cache: "no-store" });
      if (res.status === 401) {
        session = null;
        widget.message = "Session ended";
        post({ type: "autoflow:expired" });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      widget.data = await res.json();
      resize();
    } catch {
      widget.message = "Status unavailable, retrying";
      resize();
    }
    timer = setTimeout(poll, 2000);
  }

  async function start(token) {
    clearTimeout(timer);
    const res = await fetch("/embed/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      widget.message = "Sign-in refused";
      post({ type: "autoflow:error", code: res.status });
      resize();
      return;
    }
    session = (await res.json()).session;
    post({ type: "autoflow:signed-in" });
    poll();
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    if (!parents.includes(e.origin)) return;
    const d = e.data;
    if (!d || d.type !== "autoflow:token" || typeof d.token !== "string") return;
    parentOrigin = e.origin;
    start(d.token);
  });

  // Announce readiness to each allowed parent. Only the real parent's origin matches; the others are discarded.
  for (const origin of parents) window.parent.postMessage({ type: "autoflow:ready" }, origin);
})();
