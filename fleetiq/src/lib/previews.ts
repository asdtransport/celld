import type { App } from "../db/schema";

// Previews are throwaway copies of an app: `fleetiq deploy` (CLI) makes "Preview of <app> (<alias>)",
// pull request previews make "Preview of <app> (PR #<n>)". The description is the marker, so the
// rule lives here once (compliance leaves previews out of backup controls; the API labels them).
export const previewParentOf = (a: Pick<App, "description">): string | null => /^Preview of ([a-z0-9][a-z0-9-]*)(?: \(|$)/.exec(a.description ?? "")?.[1] ?? null;
export const isPreviewApp = (a: Pick<App, "description">) => previewParentOf(a) !== null;
