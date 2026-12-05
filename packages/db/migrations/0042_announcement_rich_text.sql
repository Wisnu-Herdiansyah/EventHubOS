-- Rich text in announcements (ADR-0077). Expand-only.
--
-- An announcement may carry its message as structured rich-text blocks, validated by the API's
-- schema. `body` stays the plain-text version (every email has it, and every reader of `body`
-- keeps working); `content` is null for announcements written as plain text. No HTML is stored:
-- the worker renders the email's HTML from these blocks.

ALTER TABLE eventhub.announcement
  ADD COLUMN content jsonb
    CHECK (content IS NULL
           OR (jsonb_typeof(content) = 'object'
               AND jsonb_typeof(content->'blocks') = 'array'
               AND pg_column_size(content) <= 131072));

-- Worker: an announcement's rich-text content, for the HTML email. The organization must match.
CREATE FUNCTION eventhub.announcement_content(p_announcement_id uuid, p_organization_id uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = eventhub, pg_temp
  AS $$
    SELECT a.content FROM eventhub.announcement a
     WHERE a.id = p_announcement_id AND a.organization_id = p_organization_id
  $$;

REVOKE ALL ON FUNCTION eventhub.announcement_content(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION eventhub.announcement_content(uuid, uuid) TO eventhub_worker;
