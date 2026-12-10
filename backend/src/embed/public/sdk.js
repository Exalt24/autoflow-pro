// Host-page SDK for a partner portal: AutoflowEmbed.mount(container, { frameUrl, partner, getToken }).
// getToken() runs in the partner's page and must fetch a fresh signed token from the partner's own server.
// Messages are accepted only from the iframe this SDK made (event.source) AND from the frame's exact origin;
// messages it sends name that origin as the target, so the token cannot go to a page that replaced the frame.
(() => {
  const MAX_HEIGHT = 4000;

  function mount(container, options) {
    const frameOrigin = new URL(options.frameUrl).origin;
    const iframe = document.createElement("iframe");
    iframe.src = `${frameOrigin}/embed/frame?partner=${encodeURIComponent(options.partner)}`;
    iframe.title = options.title || "Workflow status";
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
    iframe.style.cssText = "border:0;width:100%;height:120px;display:block";
    container.append(iframe);

    let destroyed = false;
    const sendToken = async () => {
      try {
        const token = await options.getToken();
        if (destroyed || !iframe.contentWindow) return;
        iframe.contentWindow.postMessage({ type: "autoflow:token", token }, frameOrigin);
      } catch (err) {
        if (options.onError) options.onError(err);
      }
    };

    const onMessage = (e) => {
      if (e.source !== iframe.contentWindow || e.origin !== frameOrigin) return;
      const d = e.data;
      if (!d || typeof d.type !== "string") return;
      if (d.type === "autoflow:ready" || d.type === "autoflow:expired") sendToken();
      else if (d.type === "autoflow:resize" && Number.isFinite(d.height) && d.height > 0) {
        iframe.style.height = `${Math.min(Math.ceil(d.height), MAX_HEIGHT)}px`;
      } else if (d.type === "autoflow:signed-in" && options.onSignedIn) options.onSignedIn();
      else if (d.type === "autoflow:error" && options.onError) options.onError(new Error(`sign-in refused (${d.code})`));
    };
    window.addEventListener("message", onMessage);

    return {
      iframe,
      destroy() {
        destroyed = true;
        window.removeEventListener("message", onMessage);
        iframe.remove();
      },
    };
  }

  window.AutoflowEmbed = Object.freeze({ mount });
})();
