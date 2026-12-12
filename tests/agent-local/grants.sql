-- Approximates Supabase default grants for the harness.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA list_hub TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
REVOKE ALL ON public.lh_agent_tokens FROM authenticated;
REVOKE ALL ON list_hub.agent_webhooks FROM PUBLIC, anon, authenticated;
REVOKE ALL ON list_hub.webhook_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.agent_webhooks TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.webhook_deliveries TO service_role;
REVOKE ALL ON list_hub.group_invites FROM PUBLIC, anon, authenticated;
REVOKE ALL ON list_hub.household_invites FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON list_hub.group_invites TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA list_hub TO authenticated, service_role;
-- Keep explicit REVOKEs from migrations (e.g. service-role-only RPCs) intact.
-- Only this migration's SECURITY DEFINER helpers that take a caller-supplied
-- group id. Do not revoke member helpers such as is_member(p_household).
REVOKE ALL ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.item_alias_set(uuid, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.repurchase_nudge_apply(uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION list_hub.possible_duplicates_for(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.possible_duplicates_for(uuid, text, uuid) TO service_role;
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'lh\_%' AND p.proname NOT LIKE 'lh_agent_%'
             AND p.proname NOT LIKE 'lh_webhook_%'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
  END LOOP;
END $$;
-- Hosted Supabase default-grants EXECUTE to anon and authenticated. REVOKE PUBLIC
-- is not enough. Agent RPCs are service_role only (lh_agent_token_labels also authenticated).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.proname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'lh\_agent\_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', r.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    IF r.proname = 'lh_agent_token_labels' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig);
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.lh_webhook_pending(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lh_webhook_pending(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.lh_webhook_record(uuid, boolean, integer, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lh_webhook_record(uuid, boolean, integer, text, boolean) TO service_role;
REVOKE ALL ON FUNCTION list_hub.enqueue_find_request_webhooks() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.enqueue_find_request_webhooks() TO postgres, service_role;
REVOKE ALL ON FUNCTION list_hub.webhook_sweep_kick() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION list_hub.webhook_sweep_kick() TO postgres, service_role;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION list_hub.webhook_sweep_kick() TO supabase_admin';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
