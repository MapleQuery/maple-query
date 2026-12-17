/** The share API wired to the real session and database (logic in share-api.ts). */
import { shareHandlers, type ShareHandlers } from "./share-api";
import { appRepo, requireUser } from "./session";

let h: ShareHandlers | null = null;

export function shareRoutes(): ShareHandlers {
  h ??= shareHandlers({ owner: requireUser, repo: appRepo });
  return h;
}

export type ShareParams = { params: Promise<{ shareId: string }> };
