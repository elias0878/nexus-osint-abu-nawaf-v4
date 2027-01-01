import { sql } from "drizzle-orm";
import { db } from "@/db";
import { subscribeInvChanged } from "@/lib/engine/events";
import { isLive } from "@/lib/engine/runner";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ id: string }> };

async function readStamp(id: number): Promise<string> {
  const r = await db.execute(sql`
    SELECT
      i.status,
      (SELECT count(*)::int FROM entities WHERE investigation_id = ${id}) AS ent_total,
      (SELECT count(*)::int FROM entities WHERE investigation_id = ${id} AND status IN ('pending', 'running')) AS ent_active,
      (SELECT COALESCE(max(id), 0)::int FROM results WHERE investigation_id = ${id}) AS max_res,
      (SELECT COALESCE(max(id), 0)::int FROM logs WHERE investigation_id = ${id}) AS max_log
    FROM investigations i WHERE i.id = ${id}
  `);
  const s = (r.rows[0] ?? {}) as Record<string, unknown>;
  return JSON.stringify({ ...s, live: isLive(id) });
}

export async function GET(req: Request, { params }: Ctx) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return new Response("bad id", { status: 400 });

  const enc = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      let last = "";
      let pushing = false;

      const push = async () => {
        if (closed || pushing) return;
        pushing = true;
        try {
          const cur = await readStamp(id);
          if (cur !== last && !closed) {
            last = cur;
            controller.enqueue(enc.encode(`event: tick\ndata: ${cur}\n\n`));
          }
        } catch {
          /* ignore transient db hiccup */
        } finally {
          pushing = false;
        }
      };

      const unsub = subscribeInvChanged(id, () => {
        void push();
      });

      const pollTimer = setInterval(() => {
        void push();
      }, 2200);

      const keepAlive = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(enc.encode(`: ping\n\n`));
          } catch {
            /* stream closed */
          }
        }
      }, 15000);

      // إغلاق تلقائي بعد 50ث ليتوافق بسلاسة مع مهلات الخوادم السحابية ثم يعيد EventSource الاتصال تلقائياً
      const maxTimer = setTimeout(() => {
        cleanup();
      }, 50000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        unsub();
        clearInterval(pollTimer);
        clearInterval(keepAlive);
        clearTimeout(maxTimer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      req.signal.addEventListener("abort", cleanup, { once: true });
      await push();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
