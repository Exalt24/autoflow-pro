import type { Tone } from "./progress";

export const colors = {
  background: "#f4f5f7",
  card: "#ffffff",
  text: "#14171f",
  muted: "#5b6372",
  border: "#e2e5ea",
  primary: "#3b5bdb",
  tone: {
    neutral: "#5b6372",
    active: "#3b5bdb",
    good: "#1f8a4c",
    bad: "#c92a2a",
    warn: "#b7791f",
  } satisfies Record<Tone, string>,
};
