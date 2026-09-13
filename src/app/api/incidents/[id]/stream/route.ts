import { getRun, snapshot } from '@/server/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Server-sent incident state.
 *
 * Pushes a full snapshot on every audit event. Snapshots are small enough (tens of KB) that
 * diffing would be premature, and a whole-state push means the UI can never drift out of
 * sync with the backend — which is the one thing it must never do.
 *
 * All controller access goes through `enqueue`/`finish` below. A stream controller throws if
 * it is written to or closed twice, and because the heartbeat, the tick handler and the
 * client's own disconnect all race, doing this by hand leaks an uncaught exception that takes
 * the server process down.
 */
/** Intake and the agent loop are both live phases; only a terminal status closes the stream. */
const isLive = (status: string) => status === 'INTAKE' || status === 'RUNNING';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const run = getRun(id);
  if (!run) return new Response('incident not found', { status: 404 });

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      let done = false;
      let queued = false;

      const enqueue = (chunk: string) => {
        if (done) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // The client went away mid-write. Stop, quietly.
          finish();
        }
      };

      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(heartbeat);
        run.emitter.off('tick', onTick);
        request.signal.removeEventListener('abort', finish);
        try {
          controller.close();
        } catch {
          // Already closed by the runtime; nothing to do.
        }
      };

      const send = () => {
        enqueue(`data: ${JSON.stringify(snapshot(run))}\n\n`);
      };

      const flush = () => {
        queued = false;
        send();
        if (!isLive(run.status)) finish();
      };

      const onTick = () => {
        // Coalesce bursts: a single agent step emits a dozen audit events.
        if (done || queued) return;
        queued = true;
        setTimeout(flush, 120);
      };

      const heartbeat = setInterval(() => enqueue(': keep-alive\n\n'), 15_000);

      run.emitter.on('tick', onTick);
      request.signal.addEventListener('abort', finish);

      send();
      // A run that finished before anyone subscribed still gets its snapshot, then closes.
      if (!isLive(run.status)) finish();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
