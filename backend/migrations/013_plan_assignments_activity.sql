-- Plan assignments + activity: which LLM (user + provider + model) is bound
-- to which plan, and a per-plan activity feed so LLMs working the same plan
-- across different browsers can see what the others are doing.

CREATE TABLE IF NOT EXISTS plan_assignments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id        UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL,
  user_name      TEXT NOT NULL,
  provider_id    TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  assigned_at    TIMESTAMPTZ DEFAULT NOW(),
  last_active_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (plan_id, user_id, provider_id, model)
);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_plan ON plan_assignments(plan_id);
CREATE INDEX IF NOT EXISTS idx_plan_assignments_space ON plan_assignments(space_id);

CREATE TABLE IF NOT EXISTS plan_activity (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id     UUID NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  space_id    UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL DEFAULT '',
  user_name   TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  detail      TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_plan_activity_plan ON plan_activity(plan_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_activity_space ON plan_activity(space_id);
