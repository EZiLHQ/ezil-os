// Exact catalog descriptors for the pinned 0019 + 0020 + 0023, and those plus 0038.
// Captured with PostgreSQL 17 (PGlite); no database row data. Unsupported shapes fail closed.
export const ENTITLEMENTS = 'public.ezil_operator_entitlements';
export const EVENTS = 'public.ezil_operator_entitlement_events';
export const literal = value => "E'" + value.replaceAll('\\', '\\\\').replaceAll("'", "''") + "'";
export function catalogSQL(table) {
    const relation = literal(table) + '::regclass';
    return `SELECT jsonb_build_object(
      'columns', (SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
        pg_get_expr(d.adbin,d.adrelid),a.attidentity,a.attgenerated,CASE WHEN a.attcollation=0 THEN NULL ELSE a.attcollation::regcollation::text END) ORDER BY a.attname)
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid=${relation} AND a.attnum>0 AND NOT a.attisdropped),
      'constraints', (SELECT jsonb_agg(jsonb_build_array(conname,pg_get_constraintdef(oid),contype,convalidated,
        condeferrable,condeferred,conislocal,coninhcount,connoinherit) ORDER BY conname)
        FROM pg_constraint WHERE conrelid=${relation}),
      'indexes', (SELECT jsonb_agg(jsonb_build_array(c.relname,pg_get_indexdef(i.indexrelid),i.indisunique,
        i.indisvalid,i.indisready,i.indislive,i.indimmediate,i.indisprimary,i.indisexclusion,
        i.indnkeyatts,i.indnatts,c.relkind,c.relpersistence) ORDER BY c.relname)
        FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=${relation}),
      'triggers', (SELECT COALESCE(jsonb_agg(jsonb_build_array(tgname,tgenabled,pg_get_triggerdef(oid)) ORDER BY tgname),'[]')
        FROM pg_trigger WHERE tgrelid=${relation} AND NOT tgisinternal))`;
}

export const EXPECTED = {
    old: {
        columns: [
            ["account_public_id","uuid",true,null,"","",null],
            ["created_at","timestamp with time zone",true,"now()","","",null],
            ["ended_at","timestamp with time zone",false,null,"","",null],
            ["ends_at","timestamp with time zone",false,null,"","",null],
            ["issued_by","text",false,null,"","","\"default\""],
            ["ref","text",true,null,"","","\"default\""],
            ["revision","integer",true,null,"","",null],
            ["sku","text",true,null,"","","\"default\""],
            ["starts_at","timestamp with time zone",true,null,"","",null],
            ["updated_at","timestamp with time zone",true,"now()","","",null],
            ["user_id","uuid",true,null,"","",null]
        ],
        indexes: [
            ["ezil_operator_entitlements_one_live","CREATE UNIQUE INDEX ezil_operator_entitlements_one_live ON public.ezil_operator_entitlements USING btree (user_id) WHERE (ended_at IS NULL)",true,true,true,true,true,false,false,1,1,"i","p"],
            ["ezil_operator_entitlements_pkey","CREATE UNIQUE INDEX ezil_operator_entitlements_pkey ON public.ezil_operator_entitlements USING btree (ref)",true,true,true,true,true,true,false,1,1,"i","p"],
            ["ezil_operator_entitlements_user","CREATE INDEX ezil_operator_entitlements_user ON public.ezil_operator_entitlements USING btree (user_id, starts_at DESC)",false,true,true,true,true,false,false,2,2,"i","p"]
        ],
        triggers: [

        ],
        constraints: [
            ["ezil_operator_entitlements_ended","CHECK (((ended_at IS NULL) OR (ended_at >= starts_at)))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_issued_by","CHECK (((issued_by IS NULL) OR (((char_length(issued_by) >= 1) AND (char_length(issued_by) <= 80)) AND (issued_by !~ '[\\u0001-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]'::text) AND (issued_by !~ '^[\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]'::text) AND (issued_by !~ '[\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]$'::text))))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_pkey","PRIMARY KEY (ref)","p",true,false,false,true,0,true],
            ["ezil_operator_entitlements_ref_check","CHECK ((ref ~ '^osg-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_revision_check","CHECK ((revision >= 1))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_sku_check","CHECK ((sku = ANY (ARRAY['standard_monthly_v3'::text, 'premium_monthly_v3'::text])))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_user_id_fkey","FOREIGN KEY (user_id) REFERENCES auth.users(id)","f",true,false,false,true,0,true],
            ["ezil_operator_entitlements_validity","CHECK (((ends_at IS NULL) OR (ends_at > starts_at)))","c",true,false,false,true,0,false]
        ]
    },
    installed: {
        columns: [
            ["access_override","boolean",true,"false","","",null],
            ["account_public_id","uuid",true,null,"","",null],
            ["created_at","timestamp with time zone",true,"now()","","",null],
            ["ended_at","timestamp with time zone",false,null,"","",null],
            ["ends_at","timestamp with time zone",false,null,"","",null],
            ["issued_by","text",false,null,"","","\"default\""],
            ["ref","text",true,null,"","","\"default\""],
            ["revision","integer",true,null,"","",null],
            ["sku","text",true,null,"","","\"default\""],
            ["starts_at","timestamp with time zone",true,null,"","",null],
            ["updated_at","timestamp with time zone",true,"now()","","",null],
            ["user_id","uuid",true,null,"","",null]
        ],
        indexes: [
            ["ezil_operator_entitlements_one_live_grant","CREATE UNIQUE INDEX ezil_operator_entitlements_one_live_grant ON public.ezil_operator_entitlements USING btree (user_id) WHERE ((ended_at IS NULL) AND (access_override = false))",true,true,true,true,true,false,false,1,1,"i","p"],
            ["ezil_operator_entitlements_one_live_override","CREATE UNIQUE INDEX ezil_operator_entitlements_one_live_override ON public.ezil_operator_entitlements USING btree (user_id) WHERE ((ended_at IS NULL) AND (access_override = true))",true,true,true,true,true,false,false,1,1,"i","p"],
            ["ezil_operator_entitlements_pkey","CREATE UNIQUE INDEX ezil_operator_entitlements_pkey ON public.ezil_operator_entitlements USING btree (ref)",true,true,true,true,true,true,false,1,1,"i","p"],
            ["ezil_operator_entitlements_user","CREATE INDEX ezil_operator_entitlements_user ON public.ezil_operator_entitlements USING btree (user_id, starts_at DESC)",false,true,true,true,true,false,false,2,2,"i","p"]
        ],
        triggers: [

        ],
        constraints: [
            ["ezil_operator_entitlements_ended","CHECK (((ended_at IS NULL) OR (ended_at >= starts_at)))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_issued_by","CHECK (((issued_by IS NULL) OR (((char_length(issued_by) >= 1) AND (char_length(issued_by) <= 80)) AND (issued_by !~ '[\\u0001-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]'::text) AND (issued_by !~ '^[\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]'::text) AND (issued_by !~ '[\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]$'::text))))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_pkey","PRIMARY KEY (ref)","p",true,false,false,true,0,true],
            ["ezil_operator_entitlements_ref_check","CHECK ((ref ~ '^osg-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_revision_check","CHECK ((revision >= 1))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_sku_kind","CHECK (((sku = ANY (ARRAY['standard_monthly_v3'::text, 'premium_monthly_v3'::text])) OR (access_override AND (sku = 'free_v3'::text))))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlements_user_id_fkey","FOREIGN KEY (user_id) REFERENCES auth.users(id)","f",true,false,false,true,0,true],
            ["ezil_operator_entitlements_validity","CHECK (((ends_at IS NULL) OR (ends_at > starts_at)))","c",true,false,false,true,0,false]
        ]
    },
    events: {
        columns: [
            ["action","text",true,null,"","","\"default\""],
            ["assignment_ref","text",false,null,"","","\"default\""],
            ["command_id","uuid",true,null,"","",null],
            ["created_at","timestamp with time zone",true,"now()","","",null],
            ["id","uuid",true,null,"","",null],
            ["operator_actor","text",true,null,"","","\"default\""],
            ["operator_via","text",true,null,"","","\"default\""],
            ["payload_sha256","text",true,null,"","","\"default\""],
            ["reason","text",true,null,"","","\"default\""],
            ["result","jsonb",true,null,"","",null],
            ["revision","integer",false,null,"","",null],
            ["sender_kid","text",true,null,"","","\"default\""],
            ["user_id","uuid",true,null,"","",null]
        ],
        indexes: [
            ["ezil_operator_entitlement_events_assignment","CREATE INDEX ezil_operator_entitlement_events_assignment ON public.ezil_operator_entitlement_events USING btree (assignment_ref, revision)",false,true,true,true,true,false,false,2,2,"i","p"],
            ["ezil_operator_entitlement_events_command_id_key","CREATE UNIQUE INDEX ezil_operator_entitlement_events_command_id_key ON public.ezil_operator_entitlement_events USING btree (command_id)",true,true,true,true,true,false,false,1,1,"i","p"],
            ["ezil_operator_entitlement_events_pkey","CREATE UNIQUE INDEX ezil_operator_entitlement_events_pkey ON public.ezil_operator_entitlement_events USING btree (id)",true,true,true,true,true,true,false,1,1,"i","p"]
        ],
        triggers: [
            ["ezil_operator_entitlement_events_append_only","O","CREATE TRIGGER ezil_operator_entitlement_events_append_only BEFORE DELETE OR UPDATE ON public.ezil_operator_entitlement_events FOR EACH ROW EXECUTE FUNCTION ezil_operator_entitlement_events_append_only()"]
        ],
        constraints: [
            ["ezil_operator_entitlement_events_action_check","CHECK ((action = ANY (ARRAY['assign'::text, 'change'::text, 'end'::text])))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_assignment_ref_fkey","FOREIGN KEY (assignment_ref) REFERENCES ezil_operator_entitlements(ref)","f",true,false,false,true,0,true],
            ["ezil_operator_entitlement_events_command_id_key","UNIQUE (command_id)","u",true,false,false,true,0,true],
            ["ezil_operator_entitlement_events_operator_actor_check","CHECK (((length(operator_actor) >= 1) AND (length(operator_actor) <= 200)))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_operator_via_check","CHECK (((length(operator_via) >= 1) AND (length(operator_via) <= 80)))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_payload_sha256_check","CHECK ((payload_sha256 ~ '^[0-9a-f]{64}$'::text))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_pkey","PRIMARY KEY (id)","p",true,false,false,true,0,true],
            ["ezil_operator_entitlement_events_reason_check","CHECK (((length(reason) >= 1) AND (length(reason) <= 500)))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_result_links","CHECK (COALESCE(((((result ->> 'outcome'::text) = 'applied'::text) AND (assignment_ref IS NOT NULL) AND (revision IS NOT NULL)) OR (((result ->> 'outcome'::text) = 'refused'::text) AND (assignment_ref IS NULL) AND (revision IS NULL))), false))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_revision_check","CHECK ((revision >= 1))","c",true,false,false,true,0,false],
            ["ezil_operator_entitlement_events_sender_kid_check","CHECK (((length(sender_kid) >= 1) AND (length(sender_kid) <= 80)))","c",true,false,false,true,0,false]
        ]
    }
};
