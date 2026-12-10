// <autoflow-run-status>: a custom element that draws one workflow run in its own shadow root.
// Its styles live in a constructed stylesheet inside the shadow root, so a host page's CSS cannot reach the card
// and the card's CSS cannot reach the page. Text only: values are set with textContent, never as HTML.
(() => {
  if (customElements.get("autoflow-run-status")) return;

  const rules = [
    // Font and colour sit on .card, a node inside the shadow tree. A host page's rules on * or on a parent
    // would otherwise flow into the card by inheritance, which shadow DOM does not stop.
    ":host { display: block; }",
    ".card { font: 14px/1.4 system-ui, sans-serif; color: #111; border: 1px solid #d0d7de; border-radius: 8px; padding: 12px 14px; background: #fff; }",
    "h3 { margin: 0 0 6px; font-size: 15px; }",
    ".state { margin: 0 0 8px; }",
    '.state[data-status="succeeded"] { color: #1a7f37; }',
    '.state[data-status="failed"] { color: #cf222e; }',
    "progress { width: 100%; height: 10px; }",
    ".empty { color: #57606a; }",
  ];
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(rules.join("\n"));

  const LABEL = { running: "Running", succeeded: "Finished", failed: "Failed" };

  class AutoflowRunStatus extends HTMLElement {
    #root;
    #name;
    #state;
    #bar;
    #empty;
    constructor() {
      super();
      this.#root = this.attachShadow({ mode: "open" });
      this.#root.adoptedStyleSheets = [sheet];
      const card = document.createElement("div");
      card.className = "card";
      this.#empty = document.createElement("p");
      this.#empty.className = "empty";
      this.#empty.textContent = "Waiting for sign-in";
      this.#name = document.createElement("h3");
      this.#state = document.createElement("p");
      this.#state.className = "state";
      this.#bar = document.createElement("progress");
      this.#name.hidden = this.#state.hidden = this.#bar.hidden = true;
      card.append(this.#empty, this.#name, this.#state, this.#bar);
      this.#root.append(card);
    }
    /** @param {{name:string,status:string,stepsDone:number,stepsTotal:number}|null} d */
    set data(d) {
      if (!d) return;
      this.#empty.hidden = true;
      this.#name.hidden = this.#state.hidden = this.#bar.hidden = false;
      this.#name.textContent = d.name;
      this.#state.dataset.status = d.status;
      this.#state.textContent = `${LABEL[d.status] ?? "Unknown"}: ${d.stepsDone} of ${d.stepsTotal} steps`;
      this.#bar.max = Math.max(1, d.stepsTotal);
      this.#bar.value = Math.min(d.stepsDone, Math.max(1, d.stepsTotal));
    }
    set message(text) {
      this.#empty.hidden = false;
      this.#name.hidden = this.#state.hidden = this.#bar.hidden = true;
      this.#empty.textContent = String(text);
    }
  }
  customElements.define("autoflow-run-status", AutoflowRunStatus);
})();
