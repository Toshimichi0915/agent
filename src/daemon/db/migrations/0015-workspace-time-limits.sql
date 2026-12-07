ALTER TABLE workspaces ADD COLUMN default_plan_time_limit_min INTEGER CHECK (default_plan_time_limit_min IS NULL OR default_plan_time_limit_min BETWEEN 1 AND 1440);
ALTER TABLE workspaces ADD COLUMN default_execution_time_limit_min INTEGER CHECK (default_execution_time_limit_min IS NULL OR default_execution_time_limit_min BETWEEN 1 AND 1440);
