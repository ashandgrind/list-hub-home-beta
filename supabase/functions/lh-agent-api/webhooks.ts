// Bundled from supabase/functions/_shared (Supabase deploys that folder with every function).
import {
  deliverWithRetries,
  findRequestEventPayload,
  classifyWebhookError,
  WEBHOOK_IN_PROCESS_ATTEMPTS,
} from "../_shared/webhooks.js";

type RpcClient = {
  rpc: (name: string, args?: Record<string, unknown>) => Promise<{ data: any; error: any }>;
};

export type WebhookJob = {
  id: string;
  group_id: string;
  token_id: string;
  find_request_id: string | null;
  event_type: string;
  payload: any;
  url: string;
  secret: string;
  agent_label?: string;
};

function waitUntil(p: Promise<unknown>) {
  try {
    const rt = (globalThis as { EdgeRuntime?: { waitUntil?: (x: Promise<unknown>) => void } }).EdgeRuntime;
    if (rt && typeof rt.waitUntil === "function") {
      rt.waitUntil(p);
      return;
    }
  } catch {
    /* local Deno has no EdgeRuntime */
  }
  p.catch((err) => console.error("lh-agent-api webhook", err));
}

export async function processWebhookJobs(svc: RpcClient, jobs: WebhookJob[], fetchImpl?: typeof fetch) {
  const results = [];
  for (const job of jobs) {
    const payload = job.payload && typeof job.payload === "object"
      ? { ...job.payload, id: job.id }
      : findRequestEventPayload({
        event: job.event_type,
        deliveryId: job.id,
        groupId: job.group_id,
        request: job.payload && job.payload.find_request,
        itemName: job.payload && job.payload.find_request && job.payload.find_request.item_name,
        createdAt: job.payload && job.payload.created_at,
      });
    const sent = await deliverWithRetries({
      url: job.url,
      secret: job.secret,
      eventType: job.event_type,
      payload,
      fetchImpl,
      maxAttempts: WEBHOOK_IN_PROCESS_ATTEMPTS,
    });
    const category = sent.category || classifyWebhookError(sent.error, sent.status || 0, !!sent.skipped);
    const rec = await svc.rpc("lh_webhook_record", {
      p_id: job.id,
      p_ok: !!sent.ok,
      p_status_code: sent.status || null,
      p_error: sent.ok ? null : category,
      p_retry: false,
    });
    if (rec.error) console.error("lh-agent-api webhook record", rec.error.message);
    results.push({ id: job.id, ok: !!sent.ok, status: sent.status, error: sent.error || null });
  }
  return results;
}

export async function deliverPending(svc: RpcClient, opts: { requestId?: string | null; groupId?: string | null } = {}) {
  const { data, error } = await svc.rpc("lh_webhook_pending", {
    p_request_id: opts.requestId || null,
    p_group_id: opts.groupId || null,
  });
  if (error) {
    console.error("lh-agent-api webhook pending", error.message);
    return { ok: false, delivered: [], error: error.message };
  }
  const jobs: WebhookJob[] = Array.isArray(data) ? data : [];
  if (!jobs.length) return { ok: true, delivered: [] };
  const delivered = await processWebhookJobs(svc, jobs);
  return { ok: true, delivered };
}

export function kickDeliverPending(svc: RpcClient, opts: { requestId?: string | null; groupId?: string | null } = {}) {
  waitUntil(deliverPending(svc, opts).then(() => undefined));
}
