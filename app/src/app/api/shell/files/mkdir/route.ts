/**
 * `/api/shell/files/mkdir` — the Files app's `mkdir` operation (issue #455).
 *
 * `mkdir` — one new folder. Its parent must exist; an existing name is a
 * refusal (`files_exists`), never a silent success.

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
export const maxDuration = 75;

export const POST = filesRoute('mkdir');
