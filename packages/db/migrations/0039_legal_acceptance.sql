-- Terms of Service and Privacy Policy acceptance (ADR-0075). Expand-only.
--
-- EventHub's own documents are published as versions by an operator (`pnpm legal:publish`), never
-- through the API. Whoever creates an organization accepts the current version of each, and an
-- Owner accepts again when a version changes. Every acceptance is kept, append-only: which
-- document version, who, when, and for which organization when it was given at creation.
-- EventHub stores the documents' versions and addresses, never their content.

CREATE TABLE eventhub.legal_document (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('terms', 'privacy')),
  version       text NOT NULL CHECK (version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
  url           text NOT NULL CHECK (url ~ '^https://[^[:space:]]+$' AND char_length(url) <= 2000),
  published_at  timestamptz NOT NULL DEFAULT now(),
  published_by  text NOT NULL CHECK (char_length(published_by) BETWEEN 2 AND 80),
  UNIQUE (kind, version)
);
CREATE INDEX legal_document_current_idx ON eventhub.legal_document (kind, published_at DESC);
CREATE TRIGGER legal_document_append_only BEFORE UPDATE OR DELETE ON eventhub.legal_document
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_mutation();
ALTER TABLE eventhub.legal_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.legal_document FORCE ROW LEVEL SECURITY;

CREATE TABLE eventhub.legal_acceptance (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES eventhub.app_user (id),
  document_id      uuid NOT NULL REFERENCES eventhub.legal_document (id),
  -- The organization created with this acceptance; null when an Owner accepted a new version.
  organization_id  uuid REFERENCES eventhub.organization (id),
  context          text NOT NULL CHECK (context IN ('organization_created', 'new_version')),
  accepted_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((context = 'organization_created') = (organization_id IS NOT NULL))
);
CREATE INDEX legal_acceptance_user_idx ON eventhub.legal_acceptance (user_id, document_id);
CREATE TRIGGER legal_acceptance_append_only BEFORE UPDATE OR DELETE ON eventhub.legal_acceptance
  FOR EACH ROW EXECUTE FUNCTION eventhub.reject_mutation();
ALTER TABLE eventhub.legal_acceptance ENABLE ROW LEVEL SECURITY;
ALTER TABLE eventhub.legal_acceptance FORCE ROW LEVEL SECURITY;
-- No policies or grants on either table: the runtime roles reach them only through the functions
-- below, and documents are published only with migrator credentials.

-- The current version of each document: the most recently published one.
CREATE FUNCTION eventhub.legal_current_documents()
  RETURNS TABLE (out_id uuid, out_kind text, out_version text, out_url text,
                 out_published_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT DISTINCT ON (d.kind) d.id, d.kind, d.version, d.url, d.published_at
      FROM eventhub.legal_document d
     WHERE d.published_at <= now()
     ORDER BY d.kind, d.published_at DESC, d.id
  $$;

-- Current documents a person has not accepted yet. Only Owners are asked again: they hold the
-- organization's relationship with EventHub.
CREATE FUNCTION eventhub.legal_pending(p_user_id uuid)
  RETURNS TABLE (out_id uuid, out_kind text, out_version text, out_url text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT c.out_id, c.out_kind, c.out_version, c.out_url
      FROM eventhub.legal_current_documents() c
     WHERE EXISTS (SELECT 1 FROM eventhub.membership m
                    JOIN eventhub.organization o ON o.id = m.organization_id
                   WHERE m.user_id = p_user_id AND m.role = 'owner' AND m.status = 'active'
                     AND o.status = 'active')
       AND NOT EXISTS (SELECT 1 FROM eventhub.legal_acceptance a
                        WHERE a.user_id = p_user_id AND a.document_id = c.out_id)
     ORDER BY c.out_kind
  $$;

-- Records acceptance of the current Terms and Privacy Policy, given as the versions the person
-- was shown. Returns 'recorded', 'stale' when either version is no longer current (nothing is
-- recorded), or 'unpublished' when the documents are not both published. Accepting a version
-- already accepted records nothing new for it.
CREATE FUNCTION eventhub.legal_record_acceptance(
  p_user_id uuid, p_terms_version text, p_privacy_version text, p_organization_id uuid)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
  DECLARE
    v_terms uuid;
    v_privacy uuid;
  BEGIN
    SELECT out_id INTO v_terms FROM eventhub.legal_current_documents()
     WHERE out_kind = 'terms';
    SELECT out_id INTO v_privacy FROM eventhub.legal_current_documents()
     WHERE out_kind = 'privacy';
    IF v_terms IS NULL OR v_privacy IS NULL THEN
      RETURN 'unpublished';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM eventhub.legal_document
                    WHERE id = v_terms AND version = p_terms_version)
       OR NOT EXISTS (SELECT 1 FROM eventhub.legal_document
                       WHERE id = v_privacy AND version = p_privacy_version) THEN
      RETURN 'stale';
    END IF;
    INSERT INTO eventhub.legal_acceptance (user_id, document_id, organization_id, context)
    SELECT p_user_id, d.id, p_organization_id,
           CASE WHEN p_organization_id IS NULL THEN 'new_version' ELSE 'organization_created' END
      FROM unnest(ARRAY[v_terms, v_privacy]) AS d(id)
     WHERE p_organization_id IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM eventhub.legal_acceptance a
                        WHERE a.user_id = p_user_id AND a.document_id = d.id);
    RETURN 'recorded';
  END $$;

REVOKE ALL ON FUNCTION eventhub.legal_current_documents() FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.legal_pending(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION eventhub.legal_record_acceptance(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.legal_current_documents() TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.legal_pending(uuid) TO eventhub_app;
GRANT EXECUTE ON FUNCTION eventhub.legal_record_acceptance(uuid, text, text, uuid) TO eventhub_app;
