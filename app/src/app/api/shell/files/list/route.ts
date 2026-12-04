/**
 * `/api/shell/files/list` — the Files app's `list` operation (issue #455).
 *
 * `list` — one folder's page: names, kinds, sizes, mtimes, sorted and
 * filtered server-side, with `scanTruncated` when the folder has more entries
 * than the scan cap. `path` is relative to `root` (`workspace` or `home`);
 * the empty path is the root itself.

 * A TRANSPORT only: authentication is `createTRPCContext`, the work goes
 * through `cloudflareGuacamole.files` (`appRouter.createCaller`), and that
 * procedure resolves the computer FROM THE CALLER. No computer id, sandbox
 * name or absolute path is accepted from the browser.
 */
import { filesRoute } from '@/server/shell/files-route';

/**
 * `maxDuration` is NOT inherited from any platform default (docs/PLATFORM-NOTES.md
 * §13): a chunked upload to a cold computer can take minutes across its many
 * requests, and the Worker's own mutation budget is 60 s per request.
 */
export const maxDuration = 35;

export const POST = filesRoute('list');
