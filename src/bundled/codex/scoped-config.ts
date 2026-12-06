// The native tool inventory is verified against this managed release.
export const SCOPED_CODEX_RELEASE = "0.174.0";

export const SCOPED_CODEX_CONFIG = {
  web_search: "disabled",
  project_doc_max_bytes: 0,
  "features.plugins": false,
  "features.hooks": false,
  "features.apps": false,
  "features.shell_tool": false,
  "features.unified_exec": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.tool_suggest": false,
  "features.browser_use": false,
  "features.browser_use_external": false,
  "features.computer_use": false,
  "features.image_generation": false,
  "features.sleep_tool": false,
  "features.view_image": false,
  "features.goals": false,
  "features.default_mode_request_user_input": false,
  "features.skip_host_skill_discovery": true,
  "tools.experimental_request_user_input.enabled": false,
  "tools.update_plan.enabled": false,
  "skills.config": [],
  "skills.include_instructions": false,
  "cloud.skills.enabled": false,
  "memories.use_memories": false,
  "memories.generate_memories": false,
} as const;

export const scopedCodexArgs = Object.entries(SCOPED_CODEX_CONFIG).flatMap(
  ([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`],
);
