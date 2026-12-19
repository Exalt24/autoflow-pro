import { z } from 'zod';

// A message from the control plane to one machine. The node refuses anything that does not
// parse, so a bad payload never reaches the ledger or the browser.
export const JobMessage = z.object({
  id: z.string().min(1).max(64),
  tenant: z.string().min(1).max(64),
  // the persistent browser profile the job belongs to
  profile: z.string().regex(/^[a-z0-9-]{1,32}$/),
  url: z.url({ protocol: /^https?$/ }),
  // optional network shaping applied through CDP before the visit
  latencyMs: z.number().int().min(0).max(5000).optional(),
});
export type JobMessage = z.infer<typeof JobMessage>;

export const JobResult = z.object({
  title: z.string(),
  finalUrl: z.string(),
  cookies: z.string(),
  browser: z.string(),
  headed: z.boolean(),
  openTargets: z.number().int(),
  latencyMs: z.number().int().optional(),
});
export type JobResult = z.infer<typeof JobResult>;
