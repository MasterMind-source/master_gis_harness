<!-- 由 scripts/gen-module-graph.ts 生成——请勿手工编辑。
     运行 `pnpm run gen-module-graph` 重新生成。 -->

# 共享实例依赖关系图

[English](module-graph.md) | 中文

`@deepseek-ai/dsh-*` harness 包之间的 peer 依赖关系。peer 表示消费端需要提供共享实例，不包括普通运行时 dependency 或仅开发期关系。该图按 `packages/<group>/<pkg>` 层级分组；边 `a --> b` 表示包 `a` peer 依赖包 `b`。名称中的 `@deepseek-ai/dsh-` 前缀已移除。

```mermaid
flowchart TD
  subgraph group_util["packages/util"]
    pkg_atomic_write["atomic-write"]
    pkg_brand["brand"]
    pkg_chunked_list["chunked-list"]
    pkg_deque["deque"]
    pkg_home_paths["home-paths"]
    pkg_http_proxy["http-proxy"]
    pkg_launch_environment["launch-environment"]
    pkg_lazy_require["lazy-require"]
    pkg_native_command["native-command"]
    pkg_official_bundles["official-bundles"]
    pkg_output_retention["output-retention"]
    pkg_package_manifest["package-manifest"]
    pkg_plugin_detail["plugin-detail"]
    pkg_plugin_market_index["plugin-market-index"]
    pkg_timeout["timeout"]
    pkg_util_code_language["util-code-language"]
    pkg_util_crypto["util-crypto"]
    pkg_util_file_drag["util-file-drag"]
    pkg_util_time["util-time"]
    pkg_util_values["util-values"]
    pkg_util_workspace_path["util-workspace-path"]
  end
  subgraph group_llm["packages/llm"]
    pkg_deepseek_llm_api_extensions["deepseek-llm-api-extensions"]
    pkg_llm["llm"]
    pkg_llm_deepseek["llm-deepseek"]
    pkg_llm_deepseek_account["llm-deepseek-account"]
    pkg_llm_deepseek_api_key["llm-deepseek-api-key"]
    pkg_llm_pi_ai["llm-pi-ai"]
    pkg_llm_retry["llm-retry"]
    pkg_plugin_package_inventory_deepseek["plugin-package-inventory-deepseek"]
    pkg_token_meter["token-meter"]
  end
  subgraph group_core["packages/core"]
    pkg_agent["agent"]
    pkg_agent_default_model["agent-default-model"]
    pkg_agent_loop["agent-loop"]
    pkg_agent_tool_presentation["agent-tool-presentation"]
    pkg_scope["scope"]
    pkg_session["session"]
    pkg_system_prompt["system-prompt"]
    pkg_tool_executor_native["tool-executor-native"]
    pkg_tool_executor_ptc["tool-executor-ptc"]
    pkg_tools["tools"]
  end
  subgraph group_goal["packages/goal"]
    pkg_command_goal["command-goal"]
    pkg_goal["goal"]
    pkg_goal_round_driver["goal-round-driver"]
    pkg_tool_goal["tool-goal"]
  end
  subgraph group_fs["packages/fs"]
    pkg_fs["fs"]
    pkg_fs_local["fs-local"]
    pkg_fs_observation_policy["fs-observation-policy"]
    pkg_fs_patch["fs-patch"]
    pkg_fs_sandbox["fs-sandbox"]
    pkg_tool_fs["tool-fs"]
    pkg_tool_fs_search["tool-fs-search"]
    pkg_tool_str_replace_editor["tool-str-replace-editor"]
  end
  subgraph group_skill["packages/skill"]
    pkg_skill["skill"]
    pkg_skill_filesystem["skill-filesystem"]
    pkg_skill_gis_bundled["skill-gis-bundled"]
    pkg_tool_skill["tool-skill"]
    pkg_tool_workspace_dependencies["tool-workspace-dependencies"]
  end
  subgraph group_subagent["packages/subagent"]
    pkg_subagent["subagent"]
    pkg_subagent_acp["subagent-acp"]
    pkg_subagent_claude_code["subagent-claude-code"]
    pkg_subagent_codex["subagent-codex"]
    pkg_subagent_dsh_sdk["subagent-dsh-sdk"]
    pkg_subagent_fork_in_process["subagent-fork-in-process"]
    pkg_subagent_spawn_in_process["subagent-spawn-in-process"]
    pkg_tool_subagent["tool-subagent"]
    pkg_tool_subagent_control["tool-subagent-control"]
  end
  subgraph group_web["packages/web"]
    pkg_tool_web["tool-web"]
    pkg_web["web"]
    pkg_web_deepseek_api["web-deepseek-api"]
    pkg_web_fetch_http["web-fetch-http"]
    pkg_web_search_deepseek["web-search-deepseek"]
    pkg_web_search_exa["web-search-exa"]
    pkg_web_search_perplexity["web-search-perplexity"]
  end
  subgraph group_spill["packages/spill"]
    pkg_spill["spill"]
    pkg_spill_local["spill-local"]
    pkg_spill_policy["spill-policy"]
  end
  subgraph group_todo["packages/todo"]
    pkg_tool_todo["tool-todo"]
  end
  subgraph group_plan["packages/plan"]
    pkg_plan_mode["plan-mode"]
  end
  subgraph group_session_query["packages/session-query"]
    pkg_session_log_export["session-log-export"]
    pkg_session_query["session-query"]
    pkg_session_query_sqlite["session-query-sqlite"]
  end
  subgraph group_acp["packages/acp"]
    pkg_acp["acp"]
  end
  subgraph group_api["packages/api"]
    pkg_api_account_controller["api-account-controller"]
    pkg_api_gateway["api-gateway"]
    pkg_api_job_controller["api-job-controller"]
    pkg_api_remote_access["api-remote-access"]
    pkg_api_remotes["api-remotes"]
    pkg_api_session_controller["api-session-controller"]
    pkg_api_settings_controller["api-settings-controller"]
    pkg_api_terminal_controller["api-terminal-controller"]
    pkg_api_workspace_controller["api-workspace-controller"]
    pkg_api_workspace_files["api-workspace-files"]
  end
  subgraph group_attachment["packages/attachment"]
    pkg_attachment["attachment"]
    pkg_attachment_local["attachment-local"]
  end
  subgraph group_boot["packages/boot"]
    pkg_app_boot["app-boot"]
    pkg_cmdline["cmdline"]
    pkg_config_editor["config-editor"]
    pkg_hmr["hmr"]
    pkg_plugin_manager["plugin-manager"]
    pkg_plugin_market["plugin-market"]
  end
  subgraph group_bundle["packages/bundle"]
    pkg_acp_app["acp-app"]
    pkg_base["base"]
    pkg_gis_3d_survey["gis-3d-survey"]
    pkg_gis_core["gis-core"]
    pkg_gis_dev_authoring["gis-dev-authoring"]
    pkg_gis_remote_sensing["gis-remote-sensing"]
    pkg_gis_terrain_hydro["gis-terrain-hydro"]
    pkg_headless["headless"]
    pkg_sdk_app["sdk-app"]
    pkg_sdk_minimal["sdk-minimal"]
    pkg_web_app["web-app"]
  end
  subgraph group_client["packages/client"]
    pkg_client_connection["client-connection"]
    pkg_client_file_upload["client-file-upload"]
    pkg_client_hmr["client-hmr"]
    pkg_client_locale["client-locale"]
    pkg_client_modules["client-modules"]
    pkg_client_product_analytics["client-product-analytics"]
    pkg_client_resources["client-resources"]
    pkg_client_shortcuts["client-shortcuts"]
    pkg_client_store["client-store"]
    pkg_client_ui_agent_preset["client-ui-agent-preset"]
    pkg_client_ui_approval["client-ui-approval"]
    pkg_client_ui_attachment["client-ui-attachment"]
    pkg_client_ui_brand_official["client-ui-brand-official"]
    pkg_client_ui_chat["client-ui-chat"]
    pkg_client_ui_commands["client-ui-commands"]
    pkg_client_ui_context_menu["client-ui-context-menu"]
    pkg_client_ui_conversation["client-ui-conversation"]
    pkg_client_ui_deliverables["client-ui-deliverables"]
    pkg_client_ui_directory_picker_browse["client-ui-directory-picker-browse"]
    pkg_client_ui_directory_picker_native["client-ui-directory-picker-native"]
    pkg_client_ui_dockkit["client-ui-dockkit"]
    pkg_client_ui_entry_customization["client-ui-entry-customization"]
    pkg_client_ui_file_actions["client-ui-file-actions"]
    pkg_client_ui_file_drag["client-ui-file-drag"]
    pkg_client_ui_goal["client-ui-goal"]
    pkg_client_ui_input_trigger["client-ui-input-trigger"]
    pkg_client_ui_jobs["client-ui-jobs"]
    pkg_client_ui_layout["client-ui-layout"]
    pkg_client_ui_message_feedback["client-ui-message-feedback"]
    pkg_client_ui_model_selection["client-ui-model-selection"]
    pkg_client_ui_open_in_app["client-ui-open-in-app"]
    pkg_client_ui_permission_presets["client-ui-permission-presets"]
    pkg_client_ui_plan["client-ui-plan"]
    pkg_client_ui_plugin_manager["client-ui-plugin-manager"]
    pkg_client_ui_plugin_market["client-ui-plugin-market"]
    pkg_client_ui_primitives["client-ui-primitives"]
    pkg_client_ui_reference["client-ui-reference"]
    pkg_client_ui_renderer["client-ui-renderer"]
    pkg_client_ui_schedule["client-ui-schedule"]
    pkg_client_ui_secret_mask["client-ui-secret-mask"]
    pkg_client_ui_session["client-ui-session"]
    pkg_client_ui_settings["client-ui-settings"]
    pkg_client_ui_settings_account["client-ui-settings-account"]
    pkg_client_ui_settings_agent_loop["client-ui-settings-agent-loop"]
    pkg_client_ui_settings_general["client-ui-settings-general"]
    pkg_client_ui_settings_models["client-ui-settings-models"]
    pkg_client_ui_settings_plugin_inventory["client-ui-settings-plugin-inventory"]
    pkg_client_ui_settings_plugins["client-ui-settings-plugins"]
    pkg_client_ui_settings_session_log["client-ui-settings-session-log"]
    pkg_client_ui_settings_shell["client-ui-settings-shell"]
    pkg_client_ui_settings_subagent["client-ui-settings-subagent"]
    pkg_client_ui_settings_web_search["client-ui-settings-web-search"]
    pkg_client_ui_shortcuts["client-ui-shortcuts"]
    pkg_client_ui_sidebar["client-ui-sidebar"]
    pkg_client_ui_sidebar_browser["client-ui-sidebar-browser"]
    pkg_client_ui_sidebar_documentpreview["client-ui-sidebar-documentpreview"]
    pkg_client_ui_sidebar_files["client-ui-sidebar-files"]
    pkg_client_ui_sidebar_right["client-ui-sidebar-right"]
    pkg_client_ui_sidebar_terminal["client-ui-sidebar-terminal"]
    pkg_client_ui_skill["client-ui-skill"]
    pkg_client_ui_slots["client-ui-slots"]
    pkg_client_ui_subagent["client-ui-subagent"]
    pkg_client_ui_theme["client-ui-theme"]
    pkg_client_ui_tool["client-ui-tool"]
    pkg_client_ui_trajectory["client-ui-trajectory"]
    pkg_client_ui_user_questions["client-ui-user-questions"]
    pkg_client_ui_workflow_run["client-ui-workflow-run"]
    pkg_client_ui_workspace["client-ui-workspace"]
    pkg_client_web["client-web"]
  end
  subgraph group_compaction["packages/compaction"]
    pkg_command_compact["command-compact"]
    pkg_compaction["compaction"]
    pkg_compaction_basic["compaction-basic"]
    pkg_compaction_image_offload["compaction-image-offload"]
    pkg_compaction_tool_result_pruner["compaction-tool-result-pruner"]
  end
  subgraph group_context["packages/context"]
    pkg_agent_instructions["agent-instructions"]
    pkg_file_reference["file-reference"]
    pkg_file_reference_local["file-reference-local"]
    pkg_harness_dev_context["harness-dev-context"]
    pkg_session_reference["session-reference"]
    pkg_time_context["time-context"]
    pkg_tmux_context["tmux-context"]
  end
  subgraph group_credentials["packages/credentials"]
    pkg_authorization["authorization"]
    pkg_credentials["credentials"]
    pkg_credentials_local["credentials-local"]
    pkg_deepseek_account["deepseek-account"]
    pkg_deepseek_account_platform["deepseek-account-platform"]
  end
  subgraph group_deliverables["packages/deliverables"]
    pkg_deliverable_file_references["deliverable-file-references"]
    pkg_tool_present["tool-present"]
    pkg_workspace_changes["workspace-changes"]
  end
  subgraph group_experimental["packages/experimental"]
    pkg_action_cards["action-cards"]
    pkg_client_ui_action_cards["client-ui-action-cards"]
    pkg_client_ui_creation_recommendations["client-ui-creation-recommendations"]
    pkg_client_ui_plugin_recommendations["client-ui-plugin-recommendations"]
    pkg_creation_recommendations["creation-recommendations"]
    pkg_experimental_agent_team["experimental-agent-team"]
    pkg_experimental_agent_team_profile["experimental-agent-team-profile"]
    pkg_experimental_api_speech_to_text["experimental-api-speech-to-text"]
    pkg_experimental_auto_review["experimental-auto-review"]
    pkg_experimental_badge_skill_bundle["experimental-badge-skill-bundle"]
    pkg_experimental_claude_code_mods["experimental-claude-code-mods"]
    pkg_experimental_client_ui_agent_team["experimental-client-ui-agent-team"]
    pkg_experimental_client_ui_claude_code_mods["experimental-client-ui-claude-code-mods"]
    pkg_experimental_client_ui_cot_translation["experimental-client-ui-cot-translation"]
    pkg_experimental_client_ui_forge["experimental-client-ui-forge"]
    pkg_experimental_client_ui_stats["experimental-client-ui-stats"]
    pkg_experimental_client_ui_voice_input["experimental-client-ui-voice-input"]
    pkg_experimental_cot_translation_bundle["experimental-cot-translation-bundle"]
    pkg_experimental_forge["experimental-forge"]
    pkg_experimental_forge_bundle["experimental-forge-bundle"]
    pkg_experimental_forge_github["experimental-forge-github"]
    pkg_experimental_forge_session["experimental-forge-session"]
    pkg_experimental_inspector["experimental-inspector"]
    pkg_experimental_inspector_profile["experimental-inspector-profile"]
    pkg_experimental_liveshare["experimental-liveshare"]
    pkg_experimental_liveshare_protocol["experimental-liveshare-protocol"]
    pkg_experimental_plugin_market_bundle["experimental-plugin-market-bundle"]
    pkg_experimental_ptc_runtime_python["experimental-ptc-runtime-python"]
    pkg_experimental_ralph_bundle["experimental-ralph-bundle"]
    pkg_experimental_session_inspector["experimental-session-inspector"]
    pkg_experimental_session_search["experimental-session-search"]
    pkg_experimental_session_titles_bundle["experimental-session-titles-bundle"]
    pkg_experimental_speech_to_text["experimental-speech-to-text"]
    pkg_experimental_speech_to_text_sensevoice["experimental-speech-to-text-sensevoice"]
    pkg_experimental_subagent_oar["experimental-subagent-oar"]
    pkg_experimental_terminal_bundle["experimental-terminal-bundle"]
    pkg_experimental_tool_agent_team["experimental-tool-agent-team"]
    pkg_experimental_tool_subagent_oar["experimental-tool-subagent-oar"]
    pkg_experimental_tool_worktree["experimental-tool-worktree"]
    pkg_experimental_translator["experimental-translator"]
    pkg_experimental_voice_input_bundle["experimental-voice-input-bundle"]
    pkg_experimental_webworker_packer["experimental-webworker-packer"]
    pkg_experimental_webworker_runtime["experimental-webworker-runtime"]
    pkg_experimental_worktree["experimental-worktree"]
    pkg_hook_protocol["hook-protocol"]
    pkg_hooks_claude_code["hooks-claude-code"]
    pkg_hooks_codex["hooks-codex"]
    pkg_personalized_recommendations["personalized-recommendations"]
    pkg_plugin_recommendations["plugin-recommendations"]
    pkg_session_title_all_prompts_llm["session-title-all-prompts-llm"]
    pkg_skill_badge["skill-badge"]
    pkg_tool_ralph["tool-ralph"]
    pkg_tool_session_query["tool-session-query"]
    pkg_tool_terminal["tool-terminal"]
    pkg_webhook["webhook"]
    pkg_webhook_github["webhook-github"]
  end
  subgraph group_extensions["packages/extensions"]
    pkg_client_ui_cordis["client-ui-cordis"]
    pkg_cordis_client_runner["cordis-client-runner"]
    pkg_cordis_host_runner["cordis-host-runner"]
    pkg_tool_cordis["tool-cordis"]
  end
  subgraph group_feedback["packages/feedback"]
    pkg_command_feedback["command-feedback"]
    pkg_message_feedback["message-feedback"]
  end
  subgraph group_gis["packages/gis"]
    pkg_gis_3d_analysis["gis-3d-analysis"]
    pkg_gis_3d_conversion["gis-3d-conversion"]
    pkg_gis_3d_digital_twin["gis-3d-digital-twin"]
    pkg_gis_3d_modeling["gis-3d-modeling"]
    pkg_gis_3d_scene["gis-3d-scene"]
    pkg_gis_3d_tiles["gis-3d-tiles"]
    pkg_gis_3d_web["gis-3d-web"]
    pkg_gis_agent_context["gis-agent-context"]
    pkg_gis_agent_planning["gis-agent-planning"]
    pkg_gis_agent_plugin_creation["gis-agent-plugin-creation"]
    pkg_gis_agent_tool_discovery["gis-agent-tool-discovery"]
    pkg_gis_bundle_manifest["gis-bundle-manifest"]
    pkg_gis_coordinate["gis-coordinate"]
    pkg_gis_data_preview["gis-data-preview"]
    pkg_gis_data_workspace["gis-data-workspace"]
    pkg_gis_delivery_export["gis-delivery-export"]
    pkg_gis_ext_colmap["gis-ext-colmap"]
    pkg_gis_ext_earth_engine["gis-ext-earth-engine"]
    pkg_gis_ext_gdal_ogr["gis-ext-gdal-ogr"]
    pkg_gis_ext_grass_gis["gis-ext-grass-gis"]
    pkg_gis_ext_ogc_processes["gis-ext-ogc-processes"]
    pkg_gis_ext_opendronemap["gis-ext-opendronemap"]
    pkg_gis_ext_otb["gis-ext-otb"]
    pkg_gis_ext_pdal["gis-ext-pdal"]
    pkg_gis_ext_postgis["gis-ext-postgis"]
    pkg_gis_ext_qgis_processing["gis-ext-qgis-processing"]
    pkg_gis_ext_rtklib["gis-ext-rtklib"]
    pkg_gis_ext_saga_gis["gis-ext-saga-gis"]
    pkg_gis_ext_whitebox["gis-ext-whitebox"]
    pkg_gis_geodesy_reference["gis-geodesy-reference"]
    pkg_gis_gnss_processing["gis-gnss-processing"]
    pkg_gis_hydro_flood["gis-hydro-flood"]
    pkg_gis_hydro_terrainflow["gis-hydro-terrainflow"]
    pkg_gis_hydro_watershed["gis-hydro-watershed"]
    pkg_gis_io_convert["gis-io-convert"]
    pkg_gis_job_management["gis-job-management"]
    pkg_gis_map_assets["gis-map-assets"]
    pkg_gis_map_compliance["gis-map-compliance"]
    pkg_gis_map_layout["gis-map-layout"]
    pkg_gis_map_production["gis-map-production"]
    pkg_gis_map_statistics["gis-map-statistics"]
    pkg_gis_map_styling["gis-map-styling"]
    pkg_gis_metadata_index["gis-metadata-index"]
    pkg_gis_network_access["gis-network-access"]
    pkg_gis_network_build["gis-network-build"]
    pkg_gis_network_route["gis-network-route"]
    pkg_gis_photo_camera["gis-photo-camera"]
    pkg_gis_photo_ortho["gis-photo-ortho"]
    pkg_gis_photo_quality["gis-photo-quality"]
    pkg_gis_photo_reconstruction["gis-photo-reconstruction"]
    pkg_gis_photo_solver["gis-photo-solver"]
    pkg_gis_plugin_activation["gis-plugin-activation"]
    pkg_gis_plugin_catalog["gis-plugin-catalog"]
    pkg_gis_pointcloud_io["gis-pointcloud-io"]
    pkg_gis_pointcloud_processing["gis-pointcloud-processing"]
    pkg_gis_pointcloud_surface["gis-pointcloud-surface"]
    pkg_gis_project_session["gis-project-session"]
    pkg_gis_provenance_evidence["gis-provenance-evidence"]
    pkg_gis_raster_algebra["gis-raster-algebra"]
    pkg_gis_raster_classification["gis-raster-classification"]
    pkg_gis_raster_grid["gis-raster-grid"]
    pkg_gis_raster_io["gis-raster-io"]
    pkg_gis_raster_statistics["gis-raster-statistics"]
    pkg_gis_rs_app_agriculture["gis-rs-app-agriculture"]
    pkg_gis_rs_app_atmosphere["gis-rs-app-atmosphere"]
    pkg_gis_rs_app_coastal_ocean["gis-rs-app-coastal-ocean"]
    pkg_gis_rs_app_cryosphere["gis-rs-app-cryosphere"]
    pkg_gis_rs_app_ecosystem["gis-rs-app-ecosystem"]
    pkg_gis_rs_app_flood["gis-rs-app-flood"]
    pkg_gis_rs_app_forestry["gis-rs-app-forestry"]
    pkg_gis_rs_app_geohazard["gis-rs-app-geohazard"]
    pkg_gis_rs_app_geology["gis-rs-app-geology"]
    pkg_gis_rs_app_inland_water["gis-rs-app-inland-water"]
    pkg_gis_rs_app_landcover["gis-rs-app-landcover"]
    pkg_gis_rs_app_soil["gis-rs-app-soil"]
    pkg_gis_rs_app_urban["gis-rs-app-urban"]
    pkg_gis_rs_app_vegetation["gis-rs-app-vegetation"]
    pkg_gis_rs_app_wildfire["gis-rs-app-wildfire"]
    pkg_gis_rs_change["gis-rs-change"]
    pkg_gis_rs_classification["gis-rs-classification"]
    pkg_gis_rs_detection["gis-rs-detection"]
    pkg_gis_rs_geometric["gis-rs-geometric"]
    pkg_gis_rs_hyperspectral["gis-rs-hyperspectral"]
    pkg_gis_rs_lidar["gis-rs-lidar"]
    pkg_gis_rs_products["gis-rs-products"]
    pkg_gis_rs_quality["gis-rs-quality"]
    pkg_gis_rs_radiometry["gis-rs-radiometry"]
    pkg_gis_rs_sar["gis-rs-sar"]
    pkg_gis_rs_segmentation["gis-rs-segmentation"]
    pkg_gis_rs_spatial_features["gis-rs-spatial-features"]
    pkg_gis_rs_spectral["gis-rs-spectral"]
    pkg_gis_rs_thermal["gis-rs-thermal"]
    pkg_gis_rs_time_series["gis-rs-time-series"]
    pkg_gis_schema_clean["gis-schema-clean"]
    pkg_gis_spatial_db["gis-spatial-db"]
    pkg_gis_stat_interpolation["gis-stat-interpolation"]
    pkg_gis_stat_pattern["gis-stat-pattern"]
    pkg_gis_stat_regression["gis-stat-regression"]
    pkg_gis_survey_adjustment["gis-survey-adjustment"]
    pkg_gis_survey_engineering["gis-survey-engineering"]
    pkg_gis_temporal_query["gis-temporal-query"]
    pkg_gis_terrain_derivatives["gis-terrain-derivatives"]
    pkg_gis_terrain_surface_model["gis-terrain-surface-model"]
    pkg_gis_terrain_visibility["gis-terrain-visibility"]
    pkg_gis_time_cube["gis-time-cube"]
    pkg_gis_trajectory["gis-trajectory"]
    pkg_gis_vector_geometry["gis-vector-geometry"]
    pkg_gis_vector_overlay["gis-vector-overlay"]
    pkg_gis_vector_spatial_join["gis-vector-spatial-join"]
    pkg_gis_vector_topology["gis-vector-topology"]
    pkg_raster_runtime["raster-runtime"]
  end
  subgraph group_guard["packages/guard"]
    pkg_repeat_tool_reminder["repeat-tool-reminder"]
    pkg_tool_call_timeout_policy["tool-call-timeout-policy"]
  end
  subgraph group_host["packages/host"]
    pkg_host_directory_picker["host-directory-picker"]
    pkg_host_directory_picker_auto["host-directory-picker-auto"]
    pkg_host_directory_picker_browse["host-directory-picker-browse"]
    pkg_host_directory_picker_native["host-directory-picker-native"]
    pkg_host_frontend_static["host-frontend-static"]
    pkg_host_open_in_app["host-open-in-app"]
    pkg_host_plugin_inventory["host-plugin-inventory"]
    pkg_host_product_telemetry_otel["host-product-telemetry-otel"]
    pkg_host_webserver["host-webserver"]
  end
  subgraph group_identity["packages/identity"]
    pkg_anonymous_user_id["anonymous-user-id"]
  end
  subgraph group_interaction["packages/interaction"]
    pkg_commands["commands"]
    pkg_permission_presets["permission-presets"]
    pkg_tool_ask_user["tool-ask-user"]
    pkg_user_approval["user-approval"]
    pkg_user_questions["user-questions"]
  end
  subgraph group_jobs["packages/jobs"]
    pkg_jobs["jobs"]
    pkg_jobs_local["jobs-local"]
    pkg_tool_jobs["tool-jobs"]
  end
  subgraph group_mcp["packages/mcp"]
    pkg_mcp_client["mcp-client"]
    pkg_mcp_qgis_desktop["mcp-qgis-desktop"]
    pkg_mcp_resources["mcp-resources"]
  end
  subgraph group_preset["packages/preset"]
    pkg_agent_preset["agent-preset"]
    pkg_agent_preset_registry["agent-preset-registry"]
    pkg_gis_context_bridge["gis-context-bridge"]
    pkg_gis_workbench_policy["gis-workbench-policy"]
    pkg_persona["persona"]
  end
  subgraph group_ptc_runtime["packages/ptc-runtime"]
    pkg_ptc_runtime["ptc-runtime"]
    pkg_ptc_runtime_node["ptc-runtime-node"]
  end
  subgraph group_sandbox["packages/sandbox"]
    pkg_sandbox["sandbox"]
    pkg_sandbox_local["sandbox-local"]
    pkg_sandbox_policy["sandbox-policy"]
    pkg_sandbox_windows_acl["sandbox-windows-acl"]
  end
  subgraph group_schedule["packages/schedule"]
    pkg_schedule["schedule"]
    pkg_tool_schedule["tool-schedule"]
  end
  subgraph group_sdk["packages/sdk"]
    pkg_sdk_client["sdk-client"]
    pkg_sdk_jsonrpc_server["sdk-jsonrpc-server"]
    pkg_sdk_protocol["sdk-protocol"]
  end
  subgraph group_session["packages/session"]
    pkg_message_quotes["message-quotes"]
    pkg_session_checkpoint_policy["session-checkpoint-policy"]
    pkg_session_format["session-format"]
    pkg_session_format_catalog["session-format-catalog"]
    pkg_session_format_v0_to_v1["session-format-v0-to-v1"]
    pkg_session_format_v1_to_v2["session-format-v1-to-v2"]
    pkg_session_format_v2_to_v3["session-format-v2-to-v3"]
    pkg_session_format_v3_to_v4["session-format-v3-to-v4"]
    pkg_session_log_deepseek["session-log-deepseek"]
    pkg_session_persistence["session-persistence"]
    pkg_session_persistence_jsonl["session-persistence-jsonl"]
    pkg_session_projection["session-projection"]
    pkg_session_projection_cache["session-projection-cache"]
    pkg_session_stats["session-stats"]
    pkg_session_telemetry["session-telemetry"]
    pkg_session_telemetry_otel["session-telemetry-otel"]
    pkg_session_title["session-title"]
    pkg_session_title_first_prompt_llm["session-title-first-prompt-llm"]
    pkg_session_title_llm["session-title-llm"]
    pkg_session_turn_outline["session-turn-outline"]
    pkg_tool_working_directory["tool-working-directory"]
    pkg_working_directory["working-directory"]
  end
  subgraph group_settings["packages/settings"]
    pkg_settings["settings"]
  end
  subgraph group_shell["packages/shell"]
    pkg_bash_local["bash-local"]
    pkg_bash_sandbox["bash-sandbox"]
    pkg_pwsh_local["pwsh-local"]
    pkg_pwsh_sandbox["pwsh-sandbox"]
    pkg_shell["shell"]
    pkg_shell_env["shell-env"]
    pkg_tool_bash["tool-bash"]
    pkg_tool_bash_persistent["tool-bash-persistent"]
    pkg_tool_pwsh["tool-pwsh"]
    pkg_tool_pwsh_persistent["tool-pwsh-persistent"]
  end
  subgraph group_storage["packages/storage"]
    pkg_storage["storage"]
    pkg_storage_domain["storage-domain"]
    pkg_storage_json["storage-json"]
    pkg_storage_sqlite["storage-sqlite"]
  end
  subgraph group_subprocess["packages/subprocess"]
    pkg_subprocess["subprocess"]
    pkg_subprocess_local["subprocess-local"]
    pkg_win32_process["win32-process"]
  end
  subgraph group_telemetry["packages/telemetry"]
    pkg_otel["otel"]
  end
  subgraph group_terminal["packages/terminal"]
    pkg_terminal["terminal"]
    pkg_terminal_bash["terminal-bash"]
  end
  subgraph group_test_support["packages/test-support"]
    pkg_agent_loop_testkit["agent-loop-testkit"]
    pkg_client_test_runtime["client-test-runtime"]
    pkg_llm_mock_server["llm-mock-server"]
    pkg_llm_replay["llm-replay"]
    pkg_loader_smoke["loader-smoke"]
    pkg_remote_mock["remote-mock"]
    pkg_session_snapshot["session-snapshot"]
    pkg_tool_testkit["tool-testkit"]
  end
  subgraph group_typert["packages/typert"]
    pkg_typert_generator["typert-generator"]
    pkg_typert_loader["typert-loader"]
    pkg_typert_protocol["typert-protocol"]
    pkg_typert_registry["typert-registry"]
  end
  subgraph group_workflow["packages/workflow"]
    pkg_tool_workflow["tool-workflow"]
    pkg_workflow["workflow"]
    pkg_workflow_ptc["workflow-ptc"]
  end
  subgraph group_workspace["packages/workspace"]
    pkg_workspace["workspace"]
  end
  pkg_session --> pkg_scope
  pkg_system_prompt --> pkg_llm
  pkg_system_prompt --> pkg_scope
  pkg_skill --> pkg_llm
  pkg_skill --> pkg_scope
  pkg_web --> pkg_llm
  pkg_api_remotes --> pkg_scope
  pkg_attachment --> pkg_brand
  pkg_app_boot --> pkg_home_paths
  pkg_app_boot --> pkg_launch_environment
  pkg_client_connection --> pkg_scope
  pkg_authorization --> pkg_credentials
  pkg_authorization --> pkg_llm
  pkg_credentials_local --> pkg_atomic_write
  pkg_credentials_local --> pkg_credentials
  pkg_credentials_local --> pkg_home_paths
  pkg_credentials_local --> pkg_launch_environment
  pkg_experimental_liveshare --> pkg_scope
  pkg_anonymous_user_id --> pkg_brand
  pkg_anonymous_user_id --> pkg_home_paths
  pkg_storage_domain --> pkg_storage
  pkg_storage_json --> pkg_storage
  pkg_storage_sqlite --> pkg_storage
  pkg_subprocess --> pkg_http_proxy
  pkg_remote_mock --> pkg_typert_protocol
  pkg_typert_loader --> pkg_typert_registry
  pkg_skill_gis_bundled --> pkg_skill
  pkg_web_fetch_http --> pkg_timeout
  pkg_web_fetch_http --> pkg_web
  pkg_web_search_exa --> pkg_launch_environment
  pkg_web_search_exa --> pkg_web
  pkg_web_search_perplexity --> pkg_launch_environment
  pkg_web_search_perplexity --> pkg_web
  pkg_spill --> pkg_brand
  pkg_spill --> pkg_llm
  pkg_spill --> pkg_session
  pkg_api_terminal_controller --> pkg_subprocess
  pkg_attachment_local --> pkg_attachment
  pkg_attachment_local --> pkg_home_paths
  pkg_hmr --> pkg_app_boot
  pkg_hmr --> pkg_cmdline
  pkg_deliverable_file_references --> pkg_system_prompt
  pkg_experimental_forge_github --> pkg_experimental_forge
  pkg_experimental_forge_github --> pkg_subprocess
  pkg_experimental_webworker_runtime --> pkg_client_connection
  pkg_experimental_webworker_runtime --> pkg_client_modules
  pkg_experimental_webworker_runtime --> pkg_host_webserver
  pkg_plugin_recommendations --> pkg_llm
  pkg_plugin_recommendations --> pkg_skill
  pkg_plugin_recommendations --> pkg_typert_protocol
  pkg_skill_badge --> pkg_skill
  pkg_host_directory_picker_auto --> pkg_client_connection
  pkg_host_directory_picker_auto --> pkg_client_ui_directory_picker_browse
  pkg_host_directory_picker_auto --> pkg_client_ui_directory_picker_native
  pkg_host_directory_picker_auto --> pkg_host_directory_picker_browse
  pkg_host_directory_picker_auto --> pkg_host_directory_picker_native
  pkg_host_directory_picker_auto --> pkg_host_webserver
  pkg_host_frontend_static --> pkg_client_connection
  pkg_host_frontend_static --> pkg_host_webserver
  pkg_persona --> pkg_system_prompt
  pkg_sandbox --> pkg_llm
  pkg_sandbox --> pkg_session
  pkg_sandbox_windows_acl --> pkg_skill
  pkg_sandbox_windows_acl --> pkg_subprocess
  pkg_session_format_catalog --> pkg_session
  pkg_session_log_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_session_log_deepseek --> pkg_session
  pkg_session_persistence --> pkg_brand
  pkg_session_persistence --> pkg_session
  pkg_session_persistence --> pkg_timeout
  pkg_session_projection --> pkg_session
  pkg_settings --> pkg_brand
  pkg_settings --> pkg_session
  pkg_subprocess_local --> pkg_subprocess
  pkg_subprocess_local --> pkg_timeout
  pkg_otel --> pkg_session
  pkg_session_snapshot --> pkg_http_proxy
  pkg_session_snapshot --> pkg_session
  pkg_fs --> pkg_brand
  pkg_fs --> pkg_llm
  pkg_fs --> pkg_sandbox
  pkg_spill_local --> pkg_spill
  pkg_session_log_export --> pkg_session
  pkg_session_log_export --> pkg_session_persistence
  pkg_config_editor --> pkg_app_boot
  pkg_config_editor --> pkg_hmr
  pkg_experimental_speech_to_text --> pkg_settings
  pkg_experimental_translator --> pkg_credentials
  pkg_experimental_translator --> pkg_launch_environment
  pkg_experimental_translator --> pkg_llm
  pkg_experimental_translator --> pkg_session
  pkg_experimental_translator --> pkg_session_persistence
  pkg_experimental_translator --> pkg_timeout
  pkg_experimental_translator --> pkg_util_values
  pkg_gis_data_preview --> pkg_subprocess_local
  pkg_gis_ext_earth_engine --> pkg_session
  pkg_gis_ext_earth_engine --> pkg_session_persistence
  pkg_gis_ext_earth_engine --> pkg_subprocess
  pkg_host_product_telemetry_otel --> pkg_otel
  pkg_ptc_runtime --> pkg_sandbox
  pkg_sandbox_local --> pkg_llm
  pkg_sandbox_local --> pkg_sandbox
  pkg_sandbox_local --> pkg_session
  pkg_session_persistence_jsonl --> pkg_session
  pkg_session_persistence_jsonl --> pkg_session_persistence
  pkg_session_projection_cache --> pkg_session
  pkg_session_projection_cache --> pkg_session_projection
  pkg_session_projection_cache --> pkg_storage_domain
  pkg_session_stats --> pkg_llm
  pkg_session_stats --> pkg_session
  pkg_session_stats --> pkg_session_projection
  pkg_session_turn_outline --> pkg_llm
  pkg_session_turn_outline --> pkg_session
  pkg_session_turn_outline --> pkg_session_projection
  pkg_shell --> pkg_sandbox
  pkg_shell --> pkg_subprocess
  pkg_workspace --> pkg_session
  pkg_workspace --> pkg_session_persistence
  pkg_workspace --> pkg_storage
  pkg_workspace --> pkg_storage_domain
  pkg_workspace --> pkg_typert_protocol
  pkg_llm_deepseek --> pkg_anonymous_user_id
  pkg_llm_deepseek --> pkg_atomic_write
  pkg_llm_deepseek --> pkg_attachment
  pkg_llm_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_llm_deepseek --> pkg_fs
  pkg_llm_deepseek --> pkg_home_paths
  pkg_llm_deepseek --> pkg_launch_environment
  pkg_llm_deepseek --> pkg_llm
  pkg_llm_deepseek --> pkg_timeout
  pkg_llm_pi_ai --> pkg_attachment
  pkg_llm_pi_ai --> pkg_authorization
  pkg_llm_pi_ai --> pkg_credentials
  pkg_llm_pi_ai --> pkg_fs
  pkg_llm_pi_ai --> pkg_launch_environment
  pkg_llm_pi_ai --> pkg_llm
  pkg_llm_pi_ai --> pkg_timeout
  pkg_agent --> pkg_llm
  pkg_agent --> pkg_scope
  pkg_agent --> pkg_session
  pkg_agent --> pkg_session_projection
  pkg_agent --> pkg_system_prompt
  pkg_agent --> pkg_typert_protocol
  pkg_agent --> pkg_util_values
  pkg_agent --> pkg_workspace
  pkg_fs_local --> pkg_fs
  pkg_fs_observation_policy --> pkg_fs
  pkg_skill_filesystem --> pkg_fs
  pkg_skill_filesystem --> pkg_home_paths
  pkg_skill_filesystem --> pkg_skill
  pkg_api_workspace_controller --> pkg_api_gateway
  pkg_api_workspace_controller --> pkg_client_connection
  pkg_api_workspace_controller --> pkg_host_directory_picker
  pkg_api_workspace_controller --> pkg_session
  pkg_api_workspace_controller --> pkg_storage_domain
  pkg_api_workspace_controller --> pkg_typert_protocol
  pkg_api_workspace_controller --> pkg_workspace
  pkg_experimental_api_speech_to_text --> pkg_experimental_speech_to_text
  pkg_experimental_api_speech_to_text --> pkg_typert_protocol
  pkg_experimental_client_ui_cot_translation --> pkg_experimental_translator
  pkg_experimental_speech_to_text_sensevoice --> pkg_experimental_speech_to_text
  pkg_experimental_speech_to_text_sensevoice --> pkg_subprocess
  pkg_hook_protocol --> pkg_session
  pkg_hook_protocol --> pkg_shell
  pkg_gis_agent_context --> pkg_fs
  pkg_gis_agent_context --> pkg_session
  pkg_bash_local --> pkg_shell
  pkg_bash_local --> pkg_subprocess
  pkg_bash_local --> pkg_timeout
  pkg_pwsh_local --> pkg_shell
  pkg_pwsh_local --> pkg_subprocess
  pkg_pwsh_local --> pkg_timeout
  pkg_llm_deepseek_api_key --> pkg_credentials
  pkg_llm_deepseek_api_key --> pkg_launch_environment
  pkg_llm_deepseek_api_key --> pkg_llm
  pkg_llm_deepseek_api_key --> pkg_llm_deepseek
  pkg_llm_retry --> pkg_agent
  pkg_llm_retry --> pkg_brand
  pkg_llm_retry --> pkg_llm
  pkg_llm_retry --> pkg_session
  pkg_llm_retry --> pkg_session_projection
  pkg_llm_retry --> pkg_timeout
  pkg_agent_default_model --> pkg_agent
  pkg_agent_default_model --> pkg_llm
  pkg_goal --> pkg_agent
  pkg_goal --> pkg_brand
  pkg_goal --> pkg_llm
  pkg_goal --> pkg_scope
  pkg_goal --> pkg_session
  pkg_goal --> pkg_session_projection
  pkg_goal --> pkg_typert_protocol
  pkg_file_reference --> pkg_agent
  pkg_harness_dev_context --> pkg_agent
  pkg_harness_dev_context --> pkg_session
  pkg_harness_dev_context --> pkg_session_projection
  pkg_harness_dev_context --> pkg_system_prompt
  pkg_time_context --> pkg_agent
  pkg_time_context --> pkg_llm
  pkg_time_context --> pkg_session
  pkg_time_context --> pkg_session_projection
  pkg_time_context --> pkg_util_time
  pkg_tmux_context --> pkg_agent
  pkg_tmux_context --> pkg_session
  pkg_tmux_context --> pkg_session_projection
  pkg_tmux_context --> pkg_shell
  pkg_deepseek_account --> pkg_agent
  pkg_deepseek_account --> pkg_brand
  pkg_deepseek_account --> pkg_llm
  pkg_deepseek_account --> pkg_util_values
  pkg_commands --> pkg_agent
  pkg_commands --> pkg_attachment
  pkg_commands --> pkg_brand
  pkg_commands --> pkg_llm
  pkg_commands --> pkg_scope
  pkg_commands --> pkg_session
  pkg_commands --> pkg_typert_protocol
  pkg_user_approval --> pkg_agent
  pkg_user_approval --> pkg_brand
  pkg_user_approval --> pkg_llm
  pkg_user_approval --> pkg_scope
  pkg_user_approval --> pkg_session
  pkg_user_approval --> pkg_session_projection
  pkg_user_approval --> pkg_system_prompt
  pkg_user_questions --> pkg_agent
  pkg_user_questions --> pkg_llm
  pkg_user_questions --> pkg_scope
  pkg_user_questions --> pkg_session
  pkg_user_questions --> pkg_session_projection
  pkg_user_questions --> pkg_typert_protocol
  pkg_jobs --> pkg_agent
  pkg_jobs --> pkg_brand
  pkg_jobs --> pkg_session
  pkg_jobs --> pkg_workspace
  pkg_sandbox_policy --> pkg_agent
  pkg_sandbox_policy --> pkg_sandbox
  pkg_sandbox_policy --> pkg_session
  pkg_sandbox_policy --> pkg_session_projection
  pkg_sandbox_policy --> pkg_system_prompt
  pkg_session_telemetry --> pkg_agent
  pkg_session_telemetry --> pkg_session
  pkg_session_title --> pkg_agent
  pkg_session_title --> pkg_brand
  pkg_session_title --> pkg_llm
  pkg_session_title --> pkg_session
  pkg_session_title --> pkg_session_projection
  pkg_working_directory --> pkg_agent
  pkg_working_directory --> pkg_fs
  pkg_working_directory --> pkg_llm
  pkg_working_directory --> pkg_session
  pkg_working_directory --> pkg_session_projection
  pkg_working_directory --> pkg_system_prompt
  pkg_terminal --> pkg_agent
  pkg_terminal --> pkg_brand
  pkg_loader_smoke --> pkg_agent
  pkg_loader_smoke --> pkg_http_proxy
  pkg_loader_smoke --> pkg_llm
  pkg_loader_smoke --> pkg_session
  pkg_workflow --> pkg_agent
  pkg_workflow --> pkg_brand
  pkg_workflow --> pkg_llm
  pkg_workflow --> pkg_session
  pkg_llm_deepseek_account --> pkg_deepseek_account
  pkg_llm_deepseek_account --> pkg_launch_environment
  pkg_llm_deepseek_account --> pkg_llm
  pkg_llm_deepseek_account --> pkg_llm_deepseek
  pkg_tools --> pkg_agent
  pkg_tools --> pkg_llm
  pkg_tools --> pkg_scope
  pkg_tools --> pkg_session
  pkg_tools --> pkg_system_prompt
  pkg_tools --> pkg_user_approval
  pkg_command_goal --> pkg_commands
  pkg_command_goal --> pkg_goal
  pkg_command_goal --> pkg_llm
  pkg_fs_sandbox --> pkg_fs
  pkg_fs_sandbox --> pkg_fs_local
  pkg_fs_sandbox --> pkg_sandbox
  pkg_fs_sandbox --> pkg_sandbox_policy
  pkg_web_deepseek_api --> pkg_agent
  pkg_web_deepseek_api --> pkg_credentials
  pkg_web_deepseek_api --> pkg_deepseek_account
  pkg_web_deepseek_api --> pkg_launch_environment
  pkg_web_deepseek_api --> pkg_session
  pkg_web_deepseek_api --> pkg_web
  pkg_web_search_deepseek --> pkg_agent
  pkg_web_search_deepseek --> pkg_credentials
  pkg_web_search_deepseek --> pkg_deepseek_account
  pkg_web_search_deepseek --> pkg_launch_environment
  pkg_web_search_deepseek --> pkg_session
  pkg_web_search_deepseek --> pkg_web
  pkg_api_account_controller --> pkg_agent
  pkg_api_account_controller --> pkg_deepseek_account
  pkg_api_account_controller --> pkg_typert_protocol
  pkg_compaction --> pkg_brand
  pkg_compaction --> pkg_commands
  pkg_compaction --> pkg_llm
  pkg_compaction --> pkg_session
  pkg_deepseek_account_platform --> pkg_authorization
  pkg_deepseek_account_platform --> pkg_credentials
  pkg_deepseek_account_platform --> pkg_deepseek_account
  pkg_deepseek_account_platform --> pkg_host_webserver
  pkg_experimental_ptc_runtime_python --> pkg_ptc_runtime
  pkg_experimental_ptc_runtime_python --> pkg_sandbox
  pkg_experimental_ptc_runtime_python --> pkg_sandbox_policy
  pkg_experimental_ptc_runtime_python --> pkg_timeout
  pkg_experimental_ptc_runtime_python --> pkg_util_values
  pkg_experimental_worktree --> pkg_agent
  pkg_experimental_worktree --> pkg_fs
  pkg_experimental_worktree --> pkg_sandbox
  pkg_experimental_worktree --> pkg_sandbox_policy
  pkg_experimental_worktree --> pkg_subprocess
  pkg_experimental_worktree --> pkg_working_directory
  pkg_command_feedback --> pkg_anonymous_user_id
  pkg_command_feedback --> pkg_commands
  pkg_command_feedback --> pkg_session
  pkg_command_feedback --> pkg_typert_protocol
  pkg_gis_job_management --> pkg_agent
  pkg_gis_job_management --> pkg_jobs
  pkg_gis_job_management --> pkg_session
  pkg_permission_presets --> pkg_agent
  pkg_permission_presets --> pkg_commands
  pkg_permission_presets --> pkg_sandbox
  pkg_permission_presets --> pkg_sandbox_policy
  pkg_permission_presets --> pkg_session
  pkg_permission_presets --> pkg_session_projection
  pkg_permission_presets --> pkg_shell
  pkg_permission_presets --> pkg_typert_protocol
  pkg_permission_presets --> pkg_user_approval
  pkg_jobs_local --> pkg_agent
  pkg_jobs_local --> pkg_jobs
  pkg_jobs_local --> pkg_scope
  pkg_jobs_local --> pkg_timeout
  pkg_ptc_runtime_node --> pkg_fs
  pkg_ptc_runtime_node --> pkg_ptc_runtime
  pkg_ptc_runtime_node --> pkg_sandbox
  pkg_ptc_runtime_node --> pkg_sandbox_policy
  pkg_ptc_runtime_node --> pkg_session
  pkg_ptc_runtime_node --> pkg_subprocess
  pkg_ptc_runtime_node --> pkg_timeout
  pkg_session_title_llm --> pkg_llm
  pkg_session_title_llm --> pkg_session
  pkg_session_title_llm --> pkg_session_title
  pkg_session_title_llm --> pkg_timeout
  pkg_bash_sandbox --> pkg_bash_local
  pkg_bash_sandbox --> pkg_sandbox
  pkg_bash_sandbox --> pkg_sandbox_policy
  pkg_bash_sandbox --> pkg_shell
  pkg_pwsh_sandbox --> pkg_pwsh_local
  pkg_pwsh_sandbox --> pkg_sandbox
  pkg_pwsh_sandbox --> pkg_sandbox_policy
  pkg_pwsh_sandbox --> pkg_shell
  pkg_terminal_bash --> pkg_agent
  pkg_terminal_bash --> pkg_sandbox
  pkg_terminal_bash --> pkg_sandbox_policy
  pkg_terminal_bash --> pkg_session
  pkg_terminal_bash --> pkg_subprocess
  pkg_terminal_bash --> pkg_terminal
  pkg_terminal_bash --> pkg_working_directory
  pkg_agent_loop --> pkg_agent
  pkg_agent_loop --> pkg_llm
  pkg_agent_loop --> pkg_scope
  pkg_agent_loop --> pkg_session
  pkg_agent_loop --> pkg_session_persistence
  pkg_agent_loop --> pkg_session_projection
  pkg_agent_loop --> pkg_system_prompt
  pkg_agent_loop --> pkg_tools
  pkg_agent_tool_presentation --> pkg_tools
  pkg_tool_executor_native --> pkg_tools
  pkg_tool_executor_ptc --> pkg_agent
  pkg_tool_executor_ptc --> pkg_llm
  pkg_tool_executor_ptc --> pkg_ptc_runtime
  pkg_tool_executor_ptc --> pkg_sandbox
  pkg_tool_executor_ptc --> pkg_sandbox_policy
  pkg_tool_executor_ptc --> pkg_scope
  pkg_tool_executor_ptc --> pkg_session
  pkg_tool_executor_ptc --> pkg_tools
  pkg_tool_executor_ptc --> pkg_user_approval
  pkg_tool_executor_ptc --> pkg_working_directory
  pkg_tool_goal --> pkg_agent
  pkg_tool_goal --> pkg_goal
  pkg_tool_goal --> pkg_llm
  pkg_tool_goal --> pkg_session
  pkg_tool_goal --> pkg_system_prompt
  pkg_tool_goal --> pkg_tools
  pkg_tool_fs --> pkg_attachment
  pkg_tool_fs --> pkg_fs
  pkg_tool_fs --> pkg_llm
  pkg_tool_fs --> pkg_sandbox
  pkg_tool_fs --> pkg_sandbox_policy
  pkg_tool_fs --> pkg_session
  pkg_tool_fs --> pkg_system_prompt
  pkg_tool_fs --> pkg_tools
  pkg_tool_fs --> pkg_user_approval
  pkg_tool_fs --> pkg_working_directory
  pkg_tool_fs_search --> pkg_llm
  pkg_tool_fs_search --> pkg_output_retention
  pkg_tool_fs_search --> pkg_session
  pkg_tool_fs_search --> pkg_spill
  pkg_tool_fs_search --> pkg_subprocess
  pkg_tool_fs_search --> pkg_system_prompt
  pkg_tool_fs_search --> pkg_timeout
  pkg_tool_fs_search --> pkg_tools
  pkg_tool_fs_search --> pkg_working_directory
  pkg_tool_str_replace_editor --> pkg_fs
  pkg_tool_str_replace_editor --> pkg_output_retention
  pkg_tool_str_replace_editor --> pkg_sandbox
  pkg_tool_str_replace_editor --> pkg_sandbox_policy
  pkg_tool_str_replace_editor --> pkg_tools
  pkg_tool_skill --> pkg_agent
  pkg_tool_skill --> pkg_llm
  pkg_tool_skill --> pkg_skill
  pkg_tool_skill --> pkg_tools
  pkg_tool_skill --> pkg_working_directory
  pkg_tool_workspace_dependencies --> pkg_tools
  pkg_tool_web --> pkg_llm
  pkg_tool_web --> pkg_system_prompt
  pkg_tool_web --> pkg_tools
  pkg_tool_web --> pkg_web
  pkg_tool_todo --> pkg_agent
  pkg_tool_todo --> pkg_session
  pkg_tool_todo --> pkg_session_projection
  pkg_tool_todo --> pkg_tools
  pkg_plan_mode --> pkg_agent
  pkg_plan_mode --> pkg_commands
  pkg_plan_mode --> pkg_llm
  pkg_plan_mode --> pkg_session
  pkg_plan_mode --> pkg_session_projection
  pkg_plan_mode --> pkg_system_prompt
  pkg_plan_mode --> pkg_tools
  pkg_plan_mode --> pkg_user_questions
  pkg_command_compact --> pkg_commands
  pkg_command_compact --> pkg_compaction
  pkg_compaction_image_offload --> pkg_agent
  pkg_compaction_image_offload --> pkg_compaction
  pkg_compaction_image_offload --> pkg_llm
  pkg_compaction_image_offload --> pkg_session
  pkg_agent_instructions --> pkg_agent
  pkg_agent_instructions --> pkg_fs
  pkg_agent_instructions --> pkg_home_paths
  pkg_agent_instructions --> pkg_llm
  pkg_agent_instructions --> pkg_session
  pkg_agent_instructions --> pkg_tools
  pkg_agent_instructions --> pkg_working_directory
  pkg_file_reference_local --> pkg_agent
  pkg_file_reference_local --> pkg_file_reference
  pkg_file_reference_local --> pkg_system_prompt
  pkg_file_reference_local --> pkg_tools
  pkg_file_reference_local --> pkg_working_directory
  pkg_tool_present --> pkg_agent
  pkg_tool_present --> pkg_fs
  pkg_tool_present --> pkg_llm
  pkg_tool_present --> pkg_session
  pkg_tool_present --> pkg_tools
  pkg_tool_present --> pkg_working_directory
  pkg_workspace_changes --> pkg_agent
  pkg_workspace_changes --> pkg_fs
  pkg_workspace_changes --> pkg_session
  pkg_workspace_changes --> pkg_subprocess
  pkg_workspace_changes --> pkg_tools
  pkg_action_cards --> pkg_llm
  pkg_action_cards --> pkg_session
  pkg_action_cards --> pkg_tools
  pkg_action_cards --> pkg_typert_protocol
  pkg_creation_recommendations --> pkg_llm
  pkg_creation_recommendations --> pkg_session
  pkg_creation_recommendations --> pkg_skill
  pkg_creation_recommendations --> pkg_tools
  pkg_experimental_client_ui_forge --> pkg_experimental_forge
  pkg_experimental_client_ui_forge --> pkg_experimental_worktree
  pkg_experimental_client_ui_forge --> pkg_fs
  pkg_experimental_client_ui_forge --> pkg_session
  pkg_experimental_client_ui_forge --> pkg_timeout
  pkg_experimental_tool_worktree --> pkg_experimental_worktree
  pkg_experimental_tool_worktree --> pkg_tools
  pkg_hooks_codex --> pkg_agent
  pkg_hooks_codex --> pkg_hook_protocol
  pkg_hooks_codex --> pkg_llm
  pkg_hooks_codex --> pkg_session
  pkg_hooks_codex --> pkg_tools
  pkg_hooks_codex --> pkg_working_directory
  pkg_session_title_all_prompts_llm --> pkg_llm
  pkg_session_title_all_prompts_llm --> pkg_session
  pkg_session_title_all_prompts_llm --> pkg_session_title
  pkg_session_title_all_prompts_llm --> pkg_session_title_llm
  pkg_tool_terminal --> pkg_agent
  pkg_tool_terminal --> pkg_jobs
  pkg_tool_terminal --> pkg_llm
  pkg_tool_terminal --> pkg_output_retention
  pkg_tool_terminal --> pkg_system_prompt
  pkg_tool_terminal --> pkg_terminal
  pkg_tool_terminal --> pkg_tools
  pkg_tool_terminal --> pkg_working_directory
  pkg_cordis_host_runner --> pkg_agent
  pkg_cordis_host_runner --> pkg_brand
  pkg_cordis_host_runner --> pkg_llm
  pkg_cordis_host_runner --> pkg_scope
  pkg_cordis_host_runner --> pkg_session
  pkg_cordis_host_runner --> pkg_tools
  pkg_cordis_host_runner --> pkg_typert_protocol
  pkg_message_feedback --> pkg_brand
  pkg_message_feedback --> pkg_command_feedback
  pkg_message_feedback --> pkg_llm
  pkg_message_feedback --> pkg_session
  pkg_message_feedback --> pkg_session_persistence
  pkg_message_feedback --> pkg_typert_protocol
  pkg_gis_3d_analysis --> pkg_sandbox_policy
  pkg_gis_3d_analysis --> pkg_session
  pkg_gis_3d_analysis --> pkg_subprocess
  pkg_gis_3d_analysis --> pkg_tools
  pkg_gis_3d_conversion --> pkg_sandbox_policy
  pkg_gis_3d_conversion --> pkg_session
  pkg_gis_3d_conversion --> pkg_subprocess
  pkg_gis_3d_conversion --> pkg_tools
  pkg_gis_3d_digital_twin --> pkg_sandbox_policy
  pkg_gis_3d_digital_twin --> pkg_session
  pkg_gis_3d_digital_twin --> pkg_subprocess
  pkg_gis_3d_digital_twin --> pkg_tools
  pkg_gis_3d_modeling --> pkg_sandbox_policy
  pkg_gis_3d_modeling --> pkg_session
  pkg_gis_3d_modeling --> pkg_subprocess
  pkg_gis_3d_modeling --> pkg_tools
  pkg_gis_3d_scene --> pkg_sandbox_policy
  pkg_gis_3d_scene --> pkg_session
  pkg_gis_3d_scene --> pkg_subprocess
  pkg_gis_3d_scene --> pkg_tools
  pkg_gis_3d_tiles --> pkg_sandbox_policy
  pkg_gis_3d_tiles --> pkg_session
  pkg_gis_3d_tiles --> pkg_subprocess
  pkg_gis_3d_tiles --> pkg_tools
  pkg_gis_3d_web --> pkg_sandbox_policy
  pkg_gis_3d_web --> pkg_session
  pkg_gis_3d_web --> pkg_subprocess
  pkg_gis_3d_web --> pkg_tools
  pkg_gis_agent_planning --> pkg_agent
  pkg_gis_agent_planning --> pkg_tools
  pkg_gis_agent_plugin_creation --> pkg_agent
  pkg_gis_agent_plugin_creation --> pkg_tools
  pkg_gis_coordinate --> pkg_subprocess
  pkg_gis_coordinate --> pkg_tools
  pkg_gis_data_workspace --> pkg_sandbox_policy
  pkg_gis_data_workspace --> pkg_session
  pkg_gis_data_workspace --> pkg_tools
  pkg_gis_delivery_export --> pkg_api_workspace_files
  pkg_gis_delivery_export --> pkg_fs
  pkg_gis_delivery_export --> pkg_llm
  pkg_gis_delivery_export --> pkg_sandbox_policy
  pkg_gis_delivery_export --> pkg_session_persistence
  pkg_gis_delivery_export --> pkg_subprocess
  pkg_gis_delivery_export --> pkg_tools
  pkg_gis_ext_colmap --> pkg_sandbox_policy
  pkg_gis_ext_colmap --> pkg_session
  pkg_gis_ext_colmap --> pkg_subprocess
  pkg_gis_ext_colmap --> pkg_tools
  pkg_gis_ext_gdal_ogr --> pkg_subprocess
  pkg_gis_ext_gdal_ogr --> pkg_tools
  pkg_gis_ext_grass_gis --> pkg_sandbox_policy
  pkg_gis_ext_grass_gis --> pkg_session
  pkg_gis_ext_grass_gis --> pkg_subprocess
  pkg_gis_ext_grass_gis --> pkg_tools
  pkg_gis_ext_ogc_processes --> pkg_sandbox_policy
  pkg_gis_ext_ogc_processes --> pkg_session
  pkg_gis_ext_ogc_processes --> pkg_subprocess
  pkg_gis_ext_ogc_processes --> pkg_tools
  pkg_gis_ext_opendronemap --> pkg_sandbox_policy
  pkg_gis_ext_opendronemap --> pkg_session
  pkg_gis_ext_opendronemap --> pkg_subprocess
  pkg_gis_ext_opendronemap --> pkg_tools
  pkg_gis_ext_otb --> pkg_sandbox_policy
  pkg_gis_ext_otb --> pkg_session
  pkg_gis_ext_otb --> pkg_subprocess
  pkg_gis_ext_otb --> pkg_tools
  pkg_gis_ext_pdal --> pkg_sandbox_policy
  pkg_gis_ext_pdal --> pkg_session
  pkg_gis_ext_pdal --> pkg_subprocess
  pkg_gis_ext_pdal --> pkg_tools
  pkg_gis_ext_postgis --> pkg_sandbox_policy
  pkg_gis_ext_postgis --> pkg_session
  pkg_gis_ext_postgis --> pkg_subprocess
  pkg_gis_ext_postgis --> pkg_tools
  pkg_gis_ext_qgis_processing --> pkg_sandbox_policy
  pkg_gis_ext_qgis_processing --> pkg_subprocess
  pkg_gis_ext_qgis_processing --> pkg_tools
  pkg_gis_ext_rtklib --> pkg_sandbox_policy
  pkg_gis_ext_rtklib --> pkg_session
  pkg_gis_ext_rtklib --> pkg_subprocess
  pkg_gis_ext_rtklib --> pkg_tools
  pkg_gis_ext_saga_gis --> pkg_sandbox_policy
  pkg_gis_ext_saga_gis --> pkg_session
  pkg_gis_ext_saga_gis --> pkg_subprocess
  pkg_gis_ext_saga_gis --> pkg_tools
  pkg_gis_ext_whitebox --> pkg_sandbox_policy
  pkg_gis_ext_whitebox --> pkg_session
  pkg_gis_ext_whitebox --> pkg_subprocess
  pkg_gis_ext_whitebox --> pkg_tools
  pkg_gis_geodesy_reference --> pkg_sandbox_policy
  pkg_gis_geodesy_reference --> pkg_session
  pkg_gis_geodesy_reference --> pkg_subprocess
  pkg_gis_geodesy_reference --> pkg_tools
  pkg_gis_gnss_processing --> pkg_sandbox_policy
  pkg_gis_gnss_processing --> pkg_session
  pkg_gis_gnss_processing --> pkg_subprocess
  pkg_gis_gnss_processing --> pkg_tools
  pkg_gis_hydro_flood --> pkg_sandbox_policy
  pkg_gis_hydro_flood --> pkg_subprocess
  pkg_gis_hydro_flood --> pkg_tools
  pkg_gis_hydro_terrainflow --> pkg_sandbox_policy
  pkg_gis_hydro_terrainflow --> pkg_subprocess
  pkg_gis_hydro_terrainflow --> pkg_tools
  pkg_gis_hydro_watershed --> pkg_sandbox_policy
  pkg_gis_hydro_watershed --> pkg_subprocess
  pkg_gis_hydro_watershed --> pkg_tools
  pkg_gis_io_convert --> pkg_subprocess
  pkg_gis_io_convert --> pkg_tools
  pkg_gis_map_assets --> pkg_sandbox_policy
  pkg_gis_map_assets --> pkg_session
  pkg_gis_map_assets --> pkg_subprocess
  pkg_gis_map_assets --> pkg_tools
  pkg_gis_map_compliance --> pkg_sandbox_policy
  pkg_gis_map_compliance --> pkg_subprocess
  pkg_gis_map_compliance --> pkg_tools
  pkg_gis_map_layout --> pkg_sandbox_policy
  pkg_gis_map_layout --> pkg_subprocess
  pkg_gis_map_layout --> pkg_tools
  pkg_gis_map_production --> pkg_sandbox_policy
  pkg_gis_map_production --> pkg_subprocess
  pkg_gis_map_production --> pkg_tools
  pkg_gis_map_statistics --> pkg_sandbox_policy
  pkg_gis_map_statistics --> pkg_session
  pkg_gis_map_statistics --> pkg_subprocess
  pkg_gis_map_statistics --> pkg_tools
  pkg_gis_map_styling --> pkg_sandbox_policy
  pkg_gis_map_styling --> pkg_tools
  pkg_gis_metadata_index --> pkg_tools
  pkg_gis_network_access --> pkg_sandbox_policy
  pkg_gis_network_access --> pkg_session
  pkg_gis_network_access --> pkg_subprocess
  pkg_gis_network_access --> pkg_tools
  pkg_gis_network_build --> pkg_sandbox_policy
  pkg_gis_network_build --> pkg_session
  pkg_gis_network_build --> pkg_subprocess
  pkg_gis_network_build --> pkg_tools
  pkg_gis_network_route --> pkg_sandbox_policy
  pkg_gis_network_route --> pkg_session
  pkg_gis_network_route --> pkg_subprocess
  pkg_gis_network_route --> pkg_tools
  pkg_gis_photo_camera --> pkg_sandbox_policy
  pkg_gis_photo_camera --> pkg_subprocess
  pkg_gis_photo_camera --> pkg_tools
  pkg_gis_photo_ortho --> pkg_sandbox_policy
  pkg_gis_photo_ortho --> pkg_session
  pkg_gis_photo_ortho --> pkg_subprocess
  pkg_gis_photo_ortho --> pkg_tools
  pkg_gis_photo_quality --> pkg_sandbox_policy
  pkg_gis_photo_quality --> pkg_session
  pkg_gis_photo_quality --> pkg_subprocess
  pkg_gis_photo_quality --> pkg_tools
  pkg_gis_photo_reconstruction --> pkg_sandbox_policy
  pkg_gis_photo_reconstruction --> pkg_session
  pkg_gis_photo_reconstruction --> pkg_subprocess
  pkg_gis_photo_reconstruction --> pkg_tools
  pkg_gis_photo_solver --> pkg_sandbox_policy
  pkg_gis_photo_solver --> pkg_session
  pkg_gis_photo_solver --> pkg_subprocess
  pkg_gis_photo_solver --> pkg_tools
  pkg_gis_pointcloud_io --> pkg_subprocess
  pkg_gis_pointcloud_io --> pkg_tools
  pkg_gis_pointcloud_processing --> pkg_subprocess
  pkg_gis_pointcloud_processing --> pkg_tools
  pkg_gis_pointcloud_surface --> pkg_subprocess
  pkg_gis_pointcloud_surface --> pkg_tools
  pkg_gis_project_session --> pkg_api_workspace_files
  pkg_gis_project_session --> pkg_fs_local
  pkg_gis_project_session --> pkg_sandbox_policy
  pkg_gis_project_session --> pkg_session
  pkg_gis_project_session --> pkg_session_persistence
  pkg_gis_project_session --> pkg_storage_domain
  pkg_gis_project_session --> pkg_tools
  pkg_gis_project_session --> pkg_workspace
  pkg_gis_provenance_evidence --> pkg_api_workspace_files
  pkg_gis_provenance_evidence --> pkg_fs
  pkg_gis_provenance_evidence --> pkg_session_persistence
  pkg_gis_provenance_evidence --> pkg_tools
  pkg_gis_raster_algebra --> pkg_subprocess
  pkg_gis_raster_algebra --> pkg_tools
  pkg_gis_raster_classification --> pkg_subprocess
  pkg_gis_raster_classification --> pkg_tools
  pkg_gis_raster_grid --> pkg_subprocess
  pkg_gis_raster_grid --> pkg_tools
  pkg_gis_raster_io --> pkg_subprocess
  pkg_gis_raster_io --> pkg_tools
  pkg_gis_raster_statistics --> pkg_sandbox_policy
  pkg_gis_raster_statistics --> pkg_subprocess
  pkg_gis_raster_statistics --> pkg_tools
  pkg_gis_rs_app_agriculture --> pkg_sandbox_policy
  pkg_gis_rs_app_agriculture --> pkg_session
  pkg_gis_rs_app_agriculture --> pkg_subprocess
  pkg_gis_rs_app_agriculture --> pkg_tools
  pkg_gis_rs_app_atmosphere --> pkg_sandbox_policy
  pkg_gis_rs_app_atmosphere --> pkg_session
  pkg_gis_rs_app_atmosphere --> pkg_subprocess
  pkg_gis_rs_app_atmosphere --> pkg_tools
  pkg_gis_rs_app_coastal_ocean --> pkg_sandbox_policy
  pkg_gis_rs_app_coastal_ocean --> pkg_session
  pkg_gis_rs_app_coastal_ocean --> pkg_subprocess
  pkg_gis_rs_app_coastal_ocean --> pkg_tools
  pkg_gis_rs_app_cryosphere --> pkg_sandbox_policy
  pkg_gis_rs_app_cryosphere --> pkg_session
  pkg_gis_rs_app_cryosphere --> pkg_subprocess
  pkg_gis_rs_app_cryosphere --> pkg_tools
  pkg_gis_rs_app_ecosystem --> pkg_sandbox_policy
  pkg_gis_rs_app_ecosystem --> pkg_session
  pkg_gis_rs_app_ecosystem --> pkg_subprocess
  pkg_gis_rs_app_ecosystem --> pkg_tools
  pkg_gis_rs_app_flood --> pkg_sandbox_policy
  pkg_gis_rs_app_flood --> pkg_session
  pkg_gis_rs_app_flood --> pkg_subprocess
  pkg_gis_rs_app_flood --> pkg_tools
  pkg_gis_rs_app_forestry --> pkg_sandbox_policy
  pkg_gis_rs_app_forestry --> pkg_session
  pkg_gis_rs_app_forestry --> pkg_subprocess
  pkg_gis_rs_app_forestry --> pkg_tools
  pkg_gis_rs_app_geohazard --> pkg_sandbox_policy
  pkg_gis_rs_app_geohazard --> pkg_session
  pkg_gis_rs_app_geohazard --> pkg_subprocess
  pkg_gis_rs_app_geohazard --> pkg_tools
  pkg_gis_rs_app_geology --> pkg_sandbox_policy
  pkg_gis_rs_app_geology --> pkg_session
  pkg_gis_rs_app_geology --> pkg_subprocess
  pkg_gis_rs_app_geology --> pkg_tools
  pkg_gis_rs_app_inland_water --> pkg_sandbox_policy
  pkg_gis_rs_app_inland_water --> pkg_session
  pkg_gis_rs_app_inland_water --> pkg_subprocess
  pkg_gis_rs_app_inland_water --> pkg_tools
  pkg_gis_rs_app_landcover --> pkg_sandbox_policy
  pkg_gis_rs_app_landcover --> pkg_session
  pkg_gis_rs_app_landcover --> pkg_subprocess
  pkg_gis_rs_app_landcover --> pkg_tools
  pkg_gis_rs_app_soil --> pkg_sandbox_policy
  pkg_gis_rs_app_soil --> pkg_session
  pkg_gis_rs_app_soil --> pkg_subprocess
  pkg_gis_rs_app_soil --> pkg_tools
  pkg_gis_rs_app_urban --> pkg_sandbox_policy
  pkg_gis_rs_app_urban --> pkg_session
  pkg_gis_rs_app_urban --> pkg_subprocess
  pkg_gis_rs_app_urban --> pkg_tools
  pkg_gis_rs_app_vegetation --> pkg_sandbox_policy
  pkg_gis_rs_app_vegetation --> pkg_session
  pkg_gis_rs_app_vegetation --> pkg_subprocess
  pkg_gis_rs_app_vegetation --> pkg_tools
  pkg_gis_rs_app_wildfire --> pkg_sandbox_policy
  pkg_gis_rs_app_wildfire --> pkg_session
  pkg_gis_rs_app_wildfire --> pkg_subprocess
  pkg_gis_rs_app_wildfire --> pkg_tools
  pkg_gis_rs_change --> pkg_sandbox_policy
  pkg_gis_rs_change --> pkg_session
  pkg_gis_rs_change --> pkg_subprocess
  pkg_gis_rs_change --> pkg_tools
  pkg_gis_rs_classification --> pkg_sandbox_policy
  pkg_gis_rs_classification --> pkg_session
  pkg_gis_rs_classification --> pkg_subprocess
  pkg_gis_rs_classification --> pkg_tools
  pkg_gis_rs_detection --> pkg_sandbox_policy
  pkg_gis_rs_detection --> pkg_session
  pkg_gis_rs_detection --> pkg_subprocess
  pkg_gis_rs_detection --> pkg_tools
  pkg_gis_rs_geometric --> pkg_sandbox_policy
  pkg_gis_rs_geometric --> pkg_session
  pkg_gis_rs_geometric --> pkg_subprocess
  pkg_gis_rs_geometric --> pkg_tools
  pkg_gis_rs_hyperspectral --> pkg_sandbox_policy
  pkg_gis_rs_hyperspectral --> pkg_session
  pkg_gis_rs_hyperspectral --> pkg_tools
  pkg_gis_rs_lidar --> pkg_sandbox_policy
  pkg_gis_rs_lidar --> pkg_session
  pkg_gis_rs_lidar --> pkg_subprocess
  pkg_gis_rs_lidar --> pkg_tools
  pkg_gis_rs_products --> pkg_sandbox_policy
  pkg_gis_rs_products --> pkg_session
  pkg_gis_rs_products --> pkg_tools
  pkg_gis_rs_quality --> pkg_sandbox_policy
  pkg_gis_rs_quality --> pkg_session
  pkg_gis_rs_quality --> pkg_subprocess
  pkg_gis_rs_quality --> pkg_tools
  pkg_gis_rs_radiometry --> pkg_sandbox_policy
  pkg_gis_rs_radiometry --> pkg_session
  pkg_gis_rs_radiometry --> pkg_subprocess
  pkg_gis_rs_radiometry --> pkg_tools
  pkg_gis_rs_sar --> pkg_sandbox_policy
  pkg_gis_rs_sar --> pkg_session
  pkg_gis_rs_sar --> pkg_subprocess
  pkg_gis_rs_sar --> pkg_tools
  pkg_gis_rs_segmentation --> pkg_sandbox_policy
  pkg_gis_rs_segmentation --> pkg_session
  pkg_gis_rs_segmentation --> pkg_subprocess
  pkg_gis_rs_segmentation --> pkg_tools
  pkg_gis_rs_spatial_features --> pkg_sandbox_policy
  pkg_gis_rs_spatial_features --> pkg_session
  pkg_gis_rs_spatial_features --> pkg_subprocess
  pkg_gis_rs_spatial_features --> pkg_tools
  pkg_gis_rs_spectral --> pkg_sandbox_policy
  pkg_gis_rs_spectral --> pkg_session
  pkg_gis_rs_spectral --> pkg_subprocess
  pkg_gis_rs_spectral --> pkg_tools
  pkg_gis_rs_thermal --> pkg_sandbox_policy
  pkg_gis_rs_thermal --> pkg_session
  pkg_gis_rs_thermal --> pkg_subprocess
  pkg_gis_rs_thermal --> pkg_tools
  pkg_gis_rs_time_series --> pkg_sandbox_policy
  pkg_gis_rs_time_series --> pkg_session
  pkg_gis_rs_time_series --> pkg_subprocess
  pkg_gis_rs_time_series --> pkg_tools
  pkg_gis_schema_clean --> pkg_subprocess
  pkg_gis_schema_clean --> pkg_tools
  pkg_gis_spatial_db --> pkg_subprocess
  pkg_gis_spatial_db --> pkg_tools
  pkg_gis_stat_interpolation --> pkg_api_workspace_files
  pkg_gis_stat_interpolation --> pkg_sandbox_policy
  pkg_gis_stat_interpolation --> pkg_subprocess
  pkg_gis_stat_interpolation --> pkg_tools
  pkg_gis_stat_pattern --> pkg_sandbox_policy
  pkg_gis_stat_pattern --> pkg_session
  pkg_gis_stat_pattern --> pkg_subprocess
  pkg_gis_stat_pattern --> pkg_tools
  pkg_gis_stat_regression --> pkg_sandbox_policy
  pkg_gis_stat_regression --> pkg_session
  pkg_gis_stat_regression --> pkg_subprocess
  pkg_gis_stat_regression --> pkg_tools
  pkg_gis_survey_adjustment --> pkg_sandbox_policy
  pkg_gis_survey_adjustment --> pkg_session
  pkg_gis_survey_adjustment --> pkg_subprocess
  pkg_gis_survey_adjustment --> pkg_tools
  pkg_gis_survey_engineering --> pkg_sandbox_policy
  pkg_gis_survey_engineering --> pkg_session
  pkg_gis_survey_engineering --> pkg_subprocess
  pkg_gis_survey_engineering --> pkg_tools
  pkg_gis_temporal_query --> pkg_session
  pkg_gis_temporal_query --> pkg_subprocess
  pkg_gis_temporal_query --> pkg_tools
  pkg_gis_terrain_derivatives --> pkg_sandbox_policy
  pkg_gis_terrain_derivatives --> pkg_subprocess
  pkg_gis_terrain_derivatives --> pkg_tools
  pkg_gis_terrain_surface_model --> pkg_sandbox_policy
  pkg_gis_terrain_surface_model --> pkg_subprocess
  pkg_gis_terrain_surface_model --> pkg_tools
  pkg_gis_terrain_visibility --> pkg_sandbox_policy
  pkg_gis_terrain_visibility --> pkg_subprocess
  pkg_gis_terrain_visibility --> pkg_tools
  pkg_gis_time_cube --> pkg_sandbox_policy
  pkg_gis_time_cube --> pkg_session
  pkg_gis_time_cube --> pkg_subprocess
  pkg_gis_time_cube --> pkg_tools
  pkg_gis_trajectory --> pkg_sandbox_policy
  pkg_gis_trajectory --> pkg_session
  pkg_gis_trajectory --> pkg_subprocess
  pkg_gis_trajectory --> pkg_tools
  pkg_gis_vector_geometry --> pkg_subprocess
  pkg_gis_vector_geometry --> pkg_tools
  pkg_gis_vector_overlay --> pkg_subprocess
  pkg_gis_vector_overlay --> pkg_tools
  pkg_gis_vector_spatial_join --> pkg_subprocess
  pkg_gis_vector_spatial_join --> pkg_tools
  pkg_gis_vector_topology --> pkg_subprocess
  pkg_gis_vector_topology --> pkg_tools
  pkg_repeat_tool_reminder --> pkg_agent
  pkg_repeat_tool_reminder --> pkg_tools
  pkg_tool_call_timeout_policy --> pkg_llm
  pkg_tool_call_timeout_policy --> pkg_timeout
  pkg_tool_call_timeout_policy --> pkg_tools
  pkg_tool_ask_user --> pkg_agent
  pkg_tool_ask_user --> pkg_tools
  pkg_tool_ask_user --> pkg_user_questions
  pkg_tool_jobs --> pkg_agent
  pkg_tool_jobs --> pkg_jobs
  pkg_tool_jobs --> pkg_llm
  pkg_tool_jobs --> pkg_output_retention
  pkg_tool_jobs --> pkg_system_prompt
  pkg_tool_jobs --> pkg_tools
  pkg_mcp_qgis_desktop --> pkg_tools
  pkg_mcp_resources --> pkg_llm
  pkg_mcp_resources --> pkg_scope
  pkg_mcp_resources --> pkg_system_prompt
  pkg_mcp_resources --> pkg_tools
  pkg_agent_preset_registry --> pkg_agent
  pkg_agent_preset_registry --> pkg_scope
  pkg_agent_preset_registry --> pkg_session
  pkg_agent_preset_registry --> pkg_session_projection
  pkg_agent_preset_registry --> pkg_settings
  pkg_agent_preset_registry --> pkg_system_prompt
  pkg_agent_preset_registry --> pkg_tools
  pkg_agent_preset_registry --> pkg_typert_protocol
  pkg_session_checkpoint_policy --> pkg_agent
  pkg_session_checkpoint_policy --> pkg_llm
  pkg_session_checkpoint_policy --> pkg_session
  pkg_session_checkpoint_policy --> pkg_session_persistence
  pkg_session_checkpoint_policy --> pkg_tools
  pkg_session_title_first_prompt_llm --> pkg_llm
  pkg_session_title_first_prompt_llm --> pkg_session
  pkg_session_title_first_prompt_llm --> pkg_session_title
  pkg_session_title_first_prompt_llm --> pkg_session_title_llm
  pkg_tool_working_directory --> pkg_tools
  pkg_tool_working_directory --> pkg_working_directory
  pkg_shell_env --> pkg_app_boot
  pkg_shell_env --> pkg_home_paths
  pkg_shell_env --> pkg_shell
  pkg_shell_env --> pkg_tools
  pkg_tool_bash_persistent --> pkg_agent
  pkg_tool_bash_persistent --> pkg_output_retention
  pkg_tool_bash_persistent --> pkg_terminal
  pkg_tool_bash_persistent --> pkg_timeout
  pkg_tool_bash_persistent --> pkg_tools
  pkg_tool_bash_persistent --> pkg_working_directory
  pkg_tool_pwsh_persistent --> pkg_agent
  pkg_tool_pwsh_persistent --> pkg_output_retention
  pkg_tool_pwsh_persistent --> pkg_terminal
  pkg_tool_pwsh_persistent --> pkg_timeout
  pkg_tool_pwsh_persistent --> pkg_tools
  pkg_tool_pwsh_persistent --> pkg_working_directory
  pkg_llm_replay --> pkg_compaction
  pkg_llm_replay --> pkg_deepseek_llm_api_extensions
  pkg_llm_replay --> pkg_llm
  pkg_llm_replay --> pkg_session
  pkg_tool_testkit --> pkg_llm
  pkg_tool_testkit --> pkg_tools
  pkg_tool_workflow --> pkg_agent
  pkg_tool_workflow --> pkg_jobs
  pkg_tool_workflow --> pkg_llm
  pkg_tool_workflow --> pkg_session
  pkg_tool_workflow --> pkg_system_prompt
  pkg_tool_workflow --> pkg_tools
  pkg_tool_workflow --> pkg_workflow
  pkg_plugin_package_inventory_deepseek --> pkg_agent
  pkg_plugin_package_inventory_deepseek --> pkg_agent_preset_registry
  pkg_plugin_package_inventory_deepseek --> pkg_deepseek_llm_api_extensions
  pkg_plugin_package_inventory_deepseek --> pkg_session
  pkg_token_meter --> pkg_compaction
  pkg_token_meter --> pkg_compaction_image_offload
  pkg_token_meter --> pkg_llm
  pkg_token_meter --> pkg_llm_retry
  pkg_token_meter --> pkg_session
  pkg_token_meter --> pkg_session_projection
  pkg_session_query --> pkg_brand
  pkg_session_query --> pkg_llm
  pkg_session_query --> pkg_session
  pkg_session_query --> pkg_session_persistence
  pkg_session_query --> pkg_session_projection
  pkg_session_query --> pkg_session_projection_cache
  pkg_session_query --> pkg_session_title
  pkg_session_query --> pkg_tool_todo
  pkg_api_settings_controller --> pkg_agent_preset_registry
  pkg_api_settings_controller --> pkg_credentials
  pkg_api_settings_controller --> pkg_native_command
  pkg_api_settings_controller --> pkg_session
  pkg_api_settings_controller --> pkg_settings
  pkg_api_settings_controller --> pkg_typert_protocol
  pkg_web_app --> pkg_shell_env
  pkg_experimental_auto_review --> pkg_agent
  pkg_experimental_auto_review --> pkg_agent_instructions
  pkg_experimental_auto_review --> pkg_llm
  pkg_experimental_auto_review --> pkg_permission_presets
  pkg_experimental_auto_review --> pkg_session
  pkg_experimental_auto_review --> pkg_tools
  pkg_experimental_auto_review --> pkg_working_directory
  pkg_experimental_forge_session --> pkg_experimental_forge
  pkg_experimental_forge_session --> pkg_sandbox_policy
  pkg_experimental_forge_session --> pkg_session
  pkg_experimental_forge_session --> pkg_session_projection
  pkg_experimental_forge_session --> pkg_shell
  pkg_experimental_forge_session --> pkg_shell_env
  pkg_experimental_forge_session --> pkg_tools
  pkg_webhook --> pkg_agent
  pkg_webhook --> pkg_agent_default_model
  pkg_webhook --> pkg_agent_preset_registry
  pkg_webhook --> pkg_llm
  pkg_webhook --> pkg_permission_presets
  pkg_webhook --> pkg_session
  pkg_webhook --> pkg_session_title
  pkg_webhook --> pkg_workspace
  pkg_tool_cordis --> pkg_agent
  pkg_tool_cordis --> pkg_app_boot
  pkg_tool_cordis --> pkg_cordis_host_runner
  pkg_tool_cordis --> pkg_tools
  pkg_host_plugin_inventory --> pkg_agent_preset_registry
  pkg_host_plugin_inventory --> pkg_brand
  pkg_host_plugin_inventory --> pkg_typert_protocol
  pkg_mcp_client --> pkg_attachment
  pkg_mcp_client --> pkg_llm
  pkg_mcp_client --> pkg_mcp_resources
  pkg_mcp_client --> pkg_scope
  pkg_mcp_client --> pkg_subprocess
  pkg_mcp_client --> pkg_system_prompt
  pkg_mcp_client --> pkg_timeout
  pkg_mcp_client --> pkg_tools
  pkg_agent_preset --> pkg_agent_preset_registry
  pkg_session_telemetry_otel --> pkg_anonymous_user_id
  pkg_session_telemetry_otel --> pkg_command_feedback
  pkg_session_telemetry_otel --> pkg_llm
  pkg_session_telemetry_otel --> pkg_message_feedback
  pkg_session_telemetry_otel --> pkg_otel
  pkg_session_telemetry_otel --> pkg_session
  pkg_session_telemetry_otel --> pkg_session_telemetry
  pkg_tool_bash --> pkg_agent
  pkg_tool_bash --> pkg_jobs
  pkg_tool_bash --> pkg_llm
  pkg_tool_bash --> pkg_sandbox
  pkg_tool_bash --> pkg_sandbox_policy
  pkg_tool_bash --> pkg_shell
  pkg_tool_bash --> pkg_shell_env
  pkg_tool_bash --> pkg_system_prompt
  pkg_tool_bash --> pkg_tools
  pkg_tool_bash --> pkg_user_approval
  pkg_tool_bash --> pkg_working_directory
  pkg_tool_pwsh --> pkg_agent
  pkg_tool_pwsh --> pkg_jobs
  pkg_tool_pwsh --> pkg_llm
  pkg_tool_pwsh --> pkg_sandbox
  pkg_tool_pwsh --> pkg_sandbox_policy
  pkg_tool_pwsh --> pkg_shell
  pkg_tool_pwsh --> pkg_shell_env
  pkg_tool_pwsh --> pkg_system_prompt
  pkg_tool_pwsh --> pkg_tools
  pkg_tool_pwsh --> pkg_user_approval
  pkg_tool_pwsh --> pkg_working_directory
  pkg_agent_loop_testkit --> pkg_agent
  pkg_agent_loop_testkit --> pkg_agent_loop
  pkg_agent_loop_testkit --> pkg_fs_local
  pkg_agent_loop_testkit --> pkg_llm
  pkg_agent_loop_testkit --> pkg_session
  pkg_agent_loop_testkit --> pkg_session_projection
  pkg_agent_loop_testkit --> pkg_system_prompt
  pkg_agent_loop_testkit --> pkg_tools
  pkg_agent_loop_testkit --> pkg_working_directory
  pkg_subagent --> pkg_agent
  pkg_subagent --> pkg_agent_preset_registry
  pkg_subagent --> pkg_attachment
  pkg_subagent --> pkg_llm
  pkg_subagent --> pkg_permission_presets
  pkg_subagent --> pkg_sandbox
  pkg_subagent --> pkg_sandbox_policy
  pkg_subagent --> pkg_scope
  pkg_subagent --> pkg_session
  pkg_subagent --> pkg_session_persistence
  pkg_subagent --> pkg_session_projection
  pkg_subagent --> pkg_session_query
  pkg_subagent --> pkg_system_prompt
  pkg_subagent --> pkg_tools
  pkg_subagent --> pkg_typert_protocol
  pkg_subagent --> pkg_user_approval
  pkg_subagent --> pkg_util_time
  pkg_subagent --> pkg_working_directory
  pkg_subagent --> pkg_workspace
  pkg_spill_policy --> pkg_attachment
  pkg_spill_policy --> pkg_fs
  pkg_spill_policy --> pkg_llm
  pkg_spill_policy --> pkg_output_retention
  pkg_spill_policy --> pkg_session
  pkg_spill_policy --> pkg_spill
  pkg_spill_policy --> pkg_token_meter
  pkg_spill_policy --> pkg_tools
  pkg_session_query_sqlite --> pkg_session
  pkg_session_query_sqlite --> pkg_session_persistence
  pkg_session_query_sqlite --> pkg_session_query
  pkg_acp --> pkg_agent
  pkg_acp --> pkg_attachment
  pkg_acp --> pkg_llm
  pkg_acp --> pkg_mcp_client
  pkg_acp --> pkg_session
  pkg_acp --> pkg_session_persistence
  pkg_acp --> pkg_token_meter
  pkg_acp --> pkg_user_approval
  pkg_plugin_manager --> pkg_brand
  pkg_plugin_manager --> pkg_hmr
  pkg_plugin_manager --> pkg_host_plugin_inventory
  pkg_plugin_manager --> pkg_sandbox
  pkg_plugin_manager --> pkg_sandbox_policy
  pkg_plugin_manager --> pkg_subprocess
  pkg_plugin_manager --> pkg_tools
  pkg_plugin_manager --> pkg_typert_protocol
  pkg_plugin_manager --> pkg_user_approval
  pkg_compaction_tool_result_pruner --> pkg_compaction
  pkg_compaction_tool_result_pruner --> pkg_llm
  pkg_compaction_tool_result_pruner --> pkg_session
  pkg_compaction_tool_result_pruner --> pkg_token_meter
  pkg_experimental_claude_code_mods --> pkg_agent
  pkg_experimental_claude_code_mods --> pkg_commands
  pkg_experimental_claude_code_mods --> pkg_fs
  pkg_experimental_claude_code_mods --> pkg_llm
  pkg_experimental_claude_code_mods --> pkg_scope
  pkg_experimental_claude_code_mods --> pkg_session
  pkg_experimental_claude_code_mods --> pkg_storage_domain
  pkg_experimental_claude_code_mods --> pkg_subprocess
  pkg_experimental_claude_code_mods --> pkg_token_meter
  pkg_experimental_claude_code_mods --> pkg_tools
  pkg_experimental_claude_code_mods --> pkg_typert_protocol
  pkg_experimental_claude_code_mods --> pkg_user_questions
  pkg_experimental_claude_code_mods --> pkg_working_directory
  pkg_tool_session_query --> pkg_agent
  pkg_tool_session_query --> pkg_llm
  pkg_tool_session_query --> pkg_session
  pkg_tool_session_query --> pkg_session_query
  pkg_tool_session_query --> pkg_system_prompt
  pkg_tool_session_query --> pkg_timeout
  pkg_tool_session_query --> pkg_tools
  pkg_webhook_github --> pkg_credentials
  pkg_webhook_github --> pkg_host_webserver
  pkg_webhook_github --> pkg_session
  pkg_webhook_github --> pkg_webhook
  pkg_gis_plugin_catalog --> pkg_app_boot
  pkg_gis_plugin_catalog --> pkg_host_plugin_inventory
  pkg_gis_plugin_catalog --> pkg_tools
  pkg_goal_round_driver --> pkg_agent
  pkg_goal_round_driver --> pkg_goal
  pkg_goal_round_driver --> pkg_llm
  pkg_goal_round_driver --> pkg_session
  pkg_goal_round_driver --> pkg_subagent
  pkg_subagent_acp --> pkg_agent
  pkg_subagent_acp --> pkg_llm
  pkg_subagent_acp --> pkg_session
  pkg_subagent_acp --> pkg_subagent
  pkg_subagent_acp --> pkg_subprocess
  pkg_subagent_acp --> pkg_timeout
  pkg_subagent_claude_code --> pkg_llm
  pkg_subagent_claude_code --> pkg_session
  pkg_subagent_claude_code --> pkg_subagent
  pkg_subagent_claude_code --> pkg_subprocess
  pkg_subagent_claude_code --> pkg_timeout
  pkg_subagent_codex --> pkg_llm
  pkg_subagent_codex --> pkg_session
  pkg_subagent_codex --> pkg_subagent
  pkg_subagent_codex --> pkg_subprocess
  pkg_subagent_codex --> pkg_timeout
  pkg_subagent_fork_in_process --> pkg_agent
  pkg_subagent_fork_in_process --> pkg_session
  pkg_subagent_fork_in_process --> pkg_subagent
  pkg_subagent_spawn_in_process --> pkg_subagent
  pkg_tool_subagent --> pkg_agent
  pkg_tool_subagent --> pkg_agent_preset_registry
  pkg_tool_subagent --> pkg_llm
  pkg_tool_subagent --> pkg_session
  pkg_tool_subagent --> pkg_session_projection
  pkg_tool_subagent --> pkg_subagent
  pkg_tool_subagent --> pkg_system_prompt
  pkg_tool_subagent --> pkg_tools
  pkg_tool_subagent_control --> pkg_agent
  pkg_tool_subagent_control --> pkg_llm
  pkg_tool_subagent_control --> pkg_session
  pkg_tool_subagent_control --> pkg_subagent
  pkg_tool_subagent_control --> pkg_tools
  pkg_api_session_controller --> pkg_agent
  pkg_api_session_controller --> pkg_agent_default_model
  pkg_api_session_controller --> pkg_agent_preset_registry
  pkg_api_session_controller --> pkg_api_gateway
  pkg_api_session_controller --> pkg_attachment
  pkg_api_session_controller --> pkg_client_connection
  pkg_api_session_controller --> pkg_client_file_upload
  pkg_api_session_controller --> pkg_commands
  pkg_api_session_controller --> pkg_credentials
  pkg_api_session_controller --> pkg_file_reference
  pkg_api_session_controller --> pkg_fs
  pkg_api_session_controller --> pkg_llm
  pkg_api_session_controller --> pkg_native_command
  pkg_api_session_controller --> pkg_scope
  pkg_api_session_controller --> pkg_session
  pkg_api_session_controller --> pkg_session_persistence
  pkg_api_session_controller --> pkg_session_projection
  pkg_api_session_controller --> pkg_session_projection_cache
  pkg_api_session_controller --> pkg_session_query
  pkg_api_session_controller --> pkg_session_title
  pkg_api_session_controller --> pkg_settings
  pkg_api_session_controller --> pkg_skill
  pkg_api_session_controller --> pkg_subagent
  pkg_api_session_controller --> pkg_typert_protocol
  pkg_api_session_controller --> pkg_typert_registry
  pkg_api_session_controller --> pkg_util_time
  pkg_api_session_controller --> pkg_util_values
  pkg_api_session_controller --> pkg_util_workspace_path
  pkg_api_session_controller --> pkg_working_directory
  pkg_api_session_controller --> pkg_workspace
  pkg_plugin_market --> pkg_plugin_manager
  pkg_plugin_market --> pkg_settings
  pkg_plugin_market --> pkg_subprocess
  pkg_plugin_market --> pkg_tools
  pkg_plugin_market --> pkg_typert_protocol
  pkg_headless --> pkg_agent
  pkg_headless --> pkg_agent_default_model
  pkg_headless --> pkg_fs
  pkg_headless --> pkg_llm
  pkg_headless --> pkg_permission_presets
  pkg_headless --> pkg_sandbox_policy
  pkg_headless --> pkg_session
  pkg_headless --> pkg_session_query
  pkg_headless --> pkg_subagent
  pkg_headless --> pkg_user_approval
  pkg_compaction_basic --> pkg_agent
  pkg_compaction_basic --> pkg_commands
  pkg_compaction_basic --> pkg_compaction
  pkg_compaction_basic --> pkg_compaction_tool_result_pruner
  pkg_compaction_basic --> pkg_llm
  pkg_compaction_basic --> pkg_session
  pkg_compaction_basic --> pkg_token_meter
  pkg_session_reference --> pkg_agent
  pkg_session_reference --> pkg_compaction
  pkg_session_reference --> pkg_llm
  pkg_session_reference --> pkg_output_retention
  pkg_session_reference --> pkg_session
  pkg_session_reference --> pkg_session_projection
  pkg_session_reference --> pkg_session_projection_cache
  pkg_session_reference --> pkg_session_query
  pkg_session_reference --> pkg_session_title
  pkg_session_reference --> pkg_spill
  pkg_session_reference --> pkg_subagent
  pkg_session_reference --> pkg_system_prompt
  pkg_session_reference --> pkg_typert_protocol
  pkg_experimental_agent_team --> pkg_agent
  pkg_experimental_agent_team --> pkg_llm
  pkg_experimental_agent_team --> pkg_session
  pkg_experimental_agent_team --> pkg_session_persistence
  pkg_experimental_agent_team --> pkg_session_projection
  pkg_experimental_agent_team --> pkg_subagent
  pkg_experimental_subagent_oar --> pkg_llm
  pkg_experimental_subagent_oar --> pkg_session
  pkg_experimental_subagent_oar --> pkg_subagent
  pkg_experimental_subagent_oar --> pkg_subprocess
  pkg_experimental_tool_subagent_oar --> pkg_subagent
  pkg_experimental_tool_subagent_oar --> pkg_tools
  pkg_hooks_claude_code --> pkg_agent
  pkg_hooks_claude_code --> pkg_hook_protocol
  pkg_hooks_claude_code --> pkg_llm
  pkg_hooks_claude_code --> pkg_session
  pkg_hooks_claude_code --> pkg_subagent
  pkg_hooks_claude_code --> pkg_tools
  pkg_hooks_claude_code --> pkg_working_directory
  pkg_tool_ralph --> pkg_agent
  pkg_tool_ralph --> pkg_llm
  pkg_tool_ralph --> pkg_subagent
  pkg_tool_ralph --> pkg_system_prompt
  pkg_tool_ralph --> pkg_tools
  pkg_tool_ralph --> pkg_workflow
  pkg_gis_agent_tool_discovery --> pkg_agent
  pkg_gis_agent_tool_discovery --> pkg_gis_plugin_catalog
  pkg_gis_agent_tool_discovery --> pkg_tools
  pkg_gis_plugin_activation --> pkg_app_boot
  pkg_gis_plugin_activation --> pkg_host_plugin_inventory
  pkg_gis_plugin_activation --> pkg_plugin_manager
  pkg_gis_plugin_activation --> pkg_session
  pkg_sdk_protocol --> pkg_commands
  pkg_sdk_protocol --> pkg_llm
  pkg_sdk_protocol --> pkg_session
  pkg_sdk_protocol --> pkg_subagent
  pkg_sdk_protocol --> pkg_user_questions
  pkg_workflow_ptc --> pkg_agent
  pkg_workflow_ptc --> pkg_llm
  pkg_workflow_ptc --> pkg_ptc_runtime
  pkg_workflow_ptc --> pkg_sandbox
  pkg_workflow_ptc --> pkg_sandbox_policy
  pkg_workflow_ptc --> pkg_session
  pkg_workflow_ptc --> pkg_subagent
  pkg_workflow_ptc --> pkg_tools
  pkg_workflow_ptc --> pkg_workflow
  pkg_workflow_ptc --> pkg_working_directory
  pkg_experimental_tool_agent_team --> pkg_agent
  pkg_experimental_tool_agent_team --> pkg_experimental_agent_team
  pkg_experimental_tool_agent_team --> pkg_session
  pkg_experimental_tool_agent_team --> pkg_system_prompt
  pkg_experimental_tool_agent_team --> pkg_tools
  pkg_schedule --> pkg_agent
  pkg_schedule --> pkg_api_session_controller
  pkg_schedule --> pkg_brand
  pkg_schedule --> pkg_llm
  pkg_schedule --> pkg_session
  pkg_schedule --> pkg_session_persistence
  pkg_schedule --> pkg_session_projection
  pkg_schedule --> pkg_storage_domain
  pkg_schedule --> pkg_subagent
  pkg_schedule --> pkg_tools
  pkg_schedule --> pkg_typert_protocol
  pkg_schedule --> pkg_util_time
  pkg_schedule --> pkg_workspace
  pkg_sdk_client --> pkg_llm
  pkg_sdk_client --> pkg_sdk_protocol
  pkg_sdk_client --> pkg_session
  pkg_client_test_runtime --> pkg_api_gateway
  pkg_client_test_runtime --> pkg_api_session_controller
  pkg_client_test_runtime --> pkg_api_workspace_controller
  pkg_client_test_runtime --> pkg_attachment
  pkg_client_test_runtime --> pkg_client_connection
  pkg_client_test_runtime --> pkg_client_hmr
  pkg_client_test_runtime --> pkg_client_modules
  pkg_client_test_runtime --> pkg_client_store
  pkg_client_test_runtime --> pkg_client_ui_chat
  pkg_client_test_runtime --> pkg_client_ui_context_menu
  pkg_client_test_runtime --> pkg_client_ui_conversation
  pkg_client_test_runtime --> pkg_client_ui_renderer
  pkg_client_test_runtime --> pkg_client_ui_session
  pkg_client_test_runtime --> pkg_client_ui_settings
  pkg_client_test_runtime --> pkg_client_ui_slots
  pkg_client_test_runtime --> pkg_client_web
  pkg_client_test_runtime --> pkg_remote_mock
  pkg_client_test_runtime --> pkg_session
  pkg_client_test_runtime --> pkg_subagent
  pkg_client_test_runtime --> pkg_typert_protocol
  pkg_subagent_dsh_sdk --> pkg_agent
  pkg_subagent_dsh_sdk --> pkg_llm
  pkg_subagent_dsh_sdk --> pkg_sdk_client
  pkg_subagent_dsh_sdk --> pkg_session
  pkg_subagent_dsh_sdk --> pkg_subagent
  pkg_subagent_dsh_sdk --> pkg_subprocess
  pkg_tool_schedule --> pkg_llm
  pkg_tool_schedule --> pkg_schedule
  pkg_tool_schedule --> pkg_subagent
  pkg_tool_schedule --> pkg_system_prompt
  pkg_tool_schedule --> pkg_tools
  pkg_sdk_jsonrpc_server --> pkg_agent
  pkg_sdk_jsonrpc_server --> pkg_attachment
  pkg_sdk_jsonrpc_server --> pkg_commands
  pkg_sdk_jsonrpc_server --> pkg_goal
  pkg_sdk_jsonrpc_server --> pkg_llm
  pkg_sdk_jsonrpc_server --> pkg_llm_deepseek_api_key
  pkg_sdk_jsonrpc_server --> pkg_schedule
  pkg_sdk_jsonrpc_server --> pkg_scope
  pkg_sdk_jsonrpc_server --> pkg_sdk_protocol
  pkg_sdk_jsonrpc_server --> pkg_session
  pkg_sdk_jsonrpc_server --> pkg_subagent
  pkg_sdk_jsonrpc_server --> pkg_user_approval
  pkg_sdk_jsonrpc_server --> pkg_user_questions
  pkg_sdk_jsonrpc_server --> pkg_working_directory
```

<!-- BEGIN GENERATED module-graph:packages -->
| `package` | `group` | `peerDependencies` |
| --- | --- | --- |
| [`atomic-write`](../packages/util/atomic-write) | `util` | — |
| [`brand`](../packages/util/brand) | `util` | — |
| [`chunked-list`](../packages/util/chunked-list) | `util` | — |
| [`deque`](../packages/util/deque) | `util` | — |
| [`home-paths`](../packages/util/home-paths) | `util` | — |
| [`http-proxy`](../packages/util/http-proxy) | `util` | — |
| [`launch-environment`](../packages/util/launch-environment) | `util` | — |
| [`lazy-require`](../packages/util/lazy-require) | `util` | — |
| [`native-command`](../packages/util/native-command) | `util` | — |
| [`official-bundles`](../packages/util/official-bundles) | `util` | — |
| [`output-retention`](../packages/util/output-retention) | `util` | — |
| [`package-manifest`](../packages/util/package-manifest) | `util` | — |
| [`plugin-detail`](../packages/util/plugin-detail) | `util` | — |
| [`plugin-market-index`](../packages/util/plugin-market-index) | `util` | — |
| [`timeout`](../packages/util/timeout) | `util` | — |
| [`util-code-language`](../packages/util/code-language) | `util` | — |
| [`util-crypto`](../packages/util/crypto) | `util` | — |
| [`util-file-drag`](../packages/util/file-drag) | `util` | — |
| [`util-time`](../packages/util/time) | `util` | — |
| [`util-values`](../packages/util/values) | `util` | — |
| [`util-workspace-path`](../packages/util/workspace-path) | `util` | — |
| [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions) | `llm` | — |
| [`llm`](../packages/llm/llm) | `llm` | — |
| [`scope`](../packages/core/scope) | `core` | — |
| [`fs-patch`](../packages/fs/fs-patch) | `fs` | — |
| [`api-gateway`](../packages/api/gateway) | `api` | — |
| [`api-job-controller`](../packages/api/job-controller) | `api` | — |
| [`api-remote-access`](../packages/api/remote-access) | `api` | — |
| [`api-workspace-files`](../packages/api/workspace-files) | `api` | — |
| [`cmdline`](../packages/boot/cmdline) | `boot` | — |
| [`acp-app`](../packages/bundle/acp-app) | `bundle` | — |
| [`base`](../packages/bundle/base) | `bundle` | — |
| [`gis-3d-survey`](../packages/bundle/gis-3d-survey) | `bundle` | — |
| [`gis-core`](../packages/bundle/gis-core) | `bundle` | — |
| [`gis-dev-authoring`](../packages/bundle/gis-dev-authoring) | `bundle` | — |
| [`gis-remote-sensing`](../packages/bundle/gis-remote-sensing) | `bundle` | — |
| [`gis-terrain-hydro`](../packages/bundle/gis-terrain-hydro) | `bundle` | — |
| [`sdk-app`](../packages/bundle/sdk-app) | `bundle` | — |
| [`sdk-minimal`](../packages/bundle/sdk-minimal) | `bundle` | — |
| [`client-file-upload`](../packages/client/file-upload) | `client` | — |
| [`client-hmr`](../packages/client/hmr) | `client` | — |
| [`client-locale`](../packages/client/locale) | `client` | — |
| [`client-modules`](../packages/client/modules) | `client` | — |
| [`client-product-analytics`](../packages/client/product-analytics) | `client` | — |
| [`client-resources`](../packages/client/resources) | `client` | — |
| [`client-shortcuts`](../packages/client/shortcuts) | `client` | — |
| [`client-store`](../packages/client/store) | `client` | — |
| [`client-ui-agent-preset`](../packages/client/ui-agent-preset) | `client` | — |
| [`client-ui-approval`](../packages/client/ui-approval) | `client` | — |
| [`client-ui-attachment`](../packages/client/ui-attachment) | `client` | — |
| [`client-ui-brand-official`](../packages/client/ui-brand-official) | `client` | — |
| [`client-ui-chat`](../packages/client/ui-chat) | `client` | — |
| [`client-ui-commands`](../packages/client/ui-commands) | `client` | — |
| [`client-ui-context-menu`](../packages/client/ui-context-menu) | `client` | — |
| [`client-ui-conversation`](../packages/client/ui-conversation) | `client` | — |
| [`client-ui-deliverables`](../packages/client/ui-deliverables) | `client` | — |
| [`client-ui-directory-picker-browse`](../packages/client/ui-directory-picker-browse) | `client` | — |
| [`client-ui-directory-picker-native`](../packages/client/ui-directory-picker-native) | `client` | — |
| [`client-ui-dockkit`](../packages/client/ui-dockkit) | `client` | — |
| [`client-ui-entry-customization`](../packages/client/ui-entry-customization) | `client` | — |
| [`client-ui-file-actions`](../packages/client/ui-file-actions) | `client` | — |
| [`client-ui-file-drag`](../packages/client/ui-file-drag) | `client` | — |
| [`client-ui-goal`](../packages/client/ui-goal) | `client` | — |
| [`client-ui-input-trigger`](../packages/client/ui-input-trigger) | `client` | — |
| [`client-ui-jobs`](../packages/client/ui-jobs) | `client` | — |
| [`client-ui-layout`](../packages/client/ui-layout) | `client` | — |
| [`client-ui-message-feedback`](../packages/client/ui-message-feedback) | `client` | — |
| [`client-ui-model-selection`](../packages/client/ui-model-selection) | `client` | — |
| [`client-ui-open-in-app`](../packages/client/ui-open-in-app) | `client` | — |
| [`client-ui-permission-presets`](../packages/client/ui-permission-presets) | `client` | — |
| [`client-ui-plan`](../packages/client/ui-plan) | `client` | — |
| [`client-ui-plugin-manager`](../packages/client/ui-plugin-manager) | `client` | — |
| [`client-ui-plugin-market`](../packages/client/ui-plugin-market) | `client` | — |
| [`client-ui-primitives`](../packages/client/ui-primitives) | `client` | — |
| [`client-ui-reference`](../packages/client/ui-reference) | `client` | — |
| [`client-ui-renderer`](../packages/client/ui-renderer) | `client` | — |
| [`client-ui-schedule`](../packages/client/ui-schedule) | `client` | — |
| [`client-ui-secret-mask`](../packages/client/ui-secret-mask) | `client` | — |
| [`client-ui-session`](../packages/client/ui-session) | `client` | — |
| [`client-ui-settings`](../packages/client/ui-settings) | `client` | — |
| [`client-ui-settings-account`](../packages/client/ui-settings-account) | `client` | — |
| [`client-ui-settings-agent-loop`](../packages/client/ui-settings-agent-loop) | `client` | — |
| [`client-ui-settings-general`](../packages/client/ui-settings-general) | `client` | — |
| [`client-ui-settings-models`](../packages/client/ui-settings-models) | `client` | — |
| [`client-ui-settings-plugin-inventory`](../packages/client/ui-settings-plugin-inventory) | `client` | — |
| [`client-ui-settings-plugins`](../packages/client/ui-settings-plugins) | `client` | — |
| [`client-ui-settings-session-log`](../packages/client/ui-settings-session-log) | `client` | — |
| [`client-ui-settings-shell`](../packages/client/ui-settings-shell) | `client` | — |
| [`client-ui-settings-subagent`](../packages/client/ui-settings-subagent) | `client` | — |
| [`client-ui-settings-web-search`](../packages/client/ui-settings-web-search) | `client` | — |
| [`client-ui-shortcuts`](../packages/client/ui-shortcuts) | `client` | — |
| [`client-ui-sidebar`](../packages/client/ui-sidebar) | `client` | — |
| [`client-ui-sidebar-browser`](../packages/client/ui-sidebar-browser) | `client` | — |
| [`client-ui-sidebar-documentpreview`](../packages/client/ui-sidebar-documentpreview) | `client` | — |
| [`client-ui-sidebar-files`](../packages/client/ui-sidebar-files) | `client` | — |
| [`client-ui-sidebar-right`](../packages/client/ui-sidebar-right) | `client` | — |
| [`client-ui-sidebar-terminal`](../packages/client/ui-sidebar-terminal) | `client` | — |
| [`client-ui-skill`](../packages/client/ui-skill) | `client` | — |
| [`client-ui-slots`](../packages/client/ui-slots) | `client` | — |
| [`client-ui-subagent`](../packages/client/ui-subagent) | `client` | — |
| [`client-ui-theme`](../packages/client/ui-theme) | `client` | — |
| [`client-ui-tool`](../packages/client/ui-tool) | `client` | — |
| [`client-ui-trajectory`](../packages/client/ui-trajectory) | `client` | — |
| [`client-ui-user-questions`](../packages/client/ui-user-questions) | `client` | — |
| [`client-ui-workflow-run`](../packages/client/ui-workflow-run) | `client` | — |
| [`client-ui-workspace`](../packages/client/ui-workspace) | `client` | — |
| [`client-web`](../packages/client/web) | `client` | — |
| [`credentials`](../packages/credentials/credentials) | `credentials` | — |
| [`client-ui-action-cards`](../packages/experimental/client-ui-action-cards) | `experimental` | — |
| [`client-ui-creation-recommendations`](../packages/experimental/client-ui-creation-recommendations) | `experimental` | — |
| [`client-ui-plugin-recommendations`](../packages/experimental/client-ui-plugin-recommendations) | `experimental` | — |
| [`experimental-agent-team-profile`](../packages/experimental/agent-team-profile) | `experimental` | — |
| [`experimental-badge-skill-bundle`](../packages/experimental/badge-skill-bundle) | `experimental` | — |
| [`experimental-client-ui-agent-team`](../packages/experimental/client-ui-agent-team) | `experimental` | — |
| [`experimental-client-ui-claude-code-mods`](../packages/experimental/client-ui-claude-code-mods) | `experimental` | — |
| [`experimental-client-ui-stats`](../packages/experimental/client-ui-stats) | `experimental` | — |
| [`experimental-client-ui-voice-input`](../packages/experimental/client-ui-voice-input) | `experimental` | — |
| [`experimental-cot-translation-bundle`](../packages/experimental/cot-translation-bundle) | `experimental` | — |
| [`experimental-forge`](../packages/experimental/forge) | `experimental` | — |
| [`experimental-forge-bundle`](../packages/experimental/forge-bundle) | `experimental` | — |
| [`experimental-inspector`](../packages/experimental/inspector) | `experimental` | — |
| [`experimental-inspector-profile`](../packages/experimental/inspector-profile) | `experimental` | — |
| [`experimental-liveshare-protocol`](../packages/experimental/liveshare-protocol) | `experimental` | — |
| [`experimental-plugin-market-bundle`](../packages/experimental/plugin-market-bundle) | `experimental` | — |
| [`experimental-ralph-bundle`](../packages/experimental/ralph-bundle) | `experimental` | — |
| [`experimental-session-inspector`](../packages/experimental/session-inspector) | `experimental` | — |
| [`experimental-session-search`](../packages/experimental/session-search) | `experimental` | — |
| [`experimental-session-titles-bundle`](../packages/experimental/session-titles-bundle) | `experimental` | — |
| [`experimental-terminal-bundle`](../packages/experimental/terminal-bundle) | `experimental` | — |
| [`experimental-voice-input-bundle`](../packages/experimental/voice-input-bundle) | `experimental` | — |
| [`experimental-webworker-packer`](../packages/experimental/webworker-packer) | `experimental` | — |
| [`personalized-recommendations`](../packages/experimental/personalized-recommendations) | `experimental` | — |
| [`client-ui-cordis`](../packages/extensions/ui-cordis) | `extensions` | — |
| [`cordis-client-runner`](../packages/extensions/cordis-client-runner) | `extensions` | — |
| [`gis-bundle-manifest`](../packages/gis/bundle-manifest) | `gis` | — |
| [`raster-runtime`](../packages/gis/raster-runtime) | `gis` | — |
| [`host-directory-picker`](../packages/host/directory-picker) | `host` | — |
| [`host-directory-picker-browse`](../packages/host/directory-picker-browse) | `host` | — |
| [`host-directory-picker-native`](../packages/host/directory-picker-native) | `host` | — |
| [`host-open-in-app`](../packages/host/open-in-app) | `host` | — |
| [`host-webserver`](../packages/host/webserver) | `host` | — |
| [`gis-context-bridge`](../packages/preset/gis-context-bridge) | `preset` | — |
| [`gis-workbench-policy`](../packages/preset/gis-workbench-policy) | `preset` | — |
| [`message-quotes`](../packages/session/message-quotes) | `session` | — |
| [`session-format`](../packages/session/session-format) | `session` | — |
| [`session-format-v0-to-v1`](../packages/session/session-format-v0-to-v1) | `session` | — |
| [`session-format-v1-to-v2`](../packages/session/session-format-v1-to-v2) | `session` | — |
| [`session-format-v2-to-v3`](../packages/session/session-format-v2-to-v3) | `session` | — |
| [`session-format-v3-to-v4`](../packages/session/session-format-v3-to-v4) | `session` | — |
| [`storage`](../packages/storage/storage) | `storage` | — |
| [`win32-process`](../packages/subprocess/win32-process) | `subprocess` | — |
| [`llm-mock-server`](../packages/test-support/llm-mock-server) | `test-support` | — |
| [`typert-generator`](../packages/typert/generator) | `typert` | — |
| [`typert-protocol`](../packages/typert/protocol) | `typert` | — |
| [`typert-registry`](../packages/typert/registry) | `typert` | — |
| [`session`](../packages/core/session) | `core` | [`scope`](../packages/core/scope) |
| [`system-prompt`](../packages/core/system-prompt) | `core` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope) |
| [`skill`](../packages/skill/skill) | `skill` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope) |
| [`web`](../packages/web/web) | `web` | [`llm`](../packages/llm/llm) |
| [`api-remotes`](../packages/api/remotes) | `api` | [`scope`](../packages/core/scope) |
| [`attachment`](../packages/attachment/attachment) | `attachment` | [`brand`](../packages/util/brand) |
| [`app-boot`](../packages/boot/app-boot) | `boot` | [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment) |
| [`client-connection`](../packages/client/connection) | `client` | [`scope`](../packages/core/scope) |
| [`authorization`](../packages/credentials/authorization) | `credentials` | [`credentials`](../packages/credentials/credentials), [`llm`](../packages/llm/llm) |
| [`credentials-local`](../packages/credentials/credentials-local) | `credentials` | [`atomic-write`](../packages/util/atomic-write), [`credentials`](../packages/credentials/credentials), [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment) |
| [`experimental-liveshare`](../packages/experimental/liveshare) | `experimental` | [`scope`](../packages/core/scope) |
| [`anonymous-user-id`](../packages/identity/anonymous-user-id) | `identity` | [`brand`](../packages/util/brand), [`home-paths`](../packages/util/home-paths) |
| [`storage-domain`](../packages/storage/storage-domain) | `storage` | [`storage`](../packages/storage/storage) |
| [`storage-json`](../packages/storage/storage-json) | `storage` | [`storage`](../packages/storage/storage) |
| [`storage-sqlite`](../packages/storage/storage-sqlite) | `storage` | [`storage`](../packages/storage/storage) |
| [`subprocess`](../packages/subprocess/subprocess) | `subprocess` | [`http-proxy`](../packages/util/http-proxy) |
| [`remote-mock`](../packages/test-support/remote-mock) | `test-support` | [`typert-protocol`](../packages/typert/protocol) |
| [`typert-loader`](../packages/typert/loader) | `typert` | [`typert-registry`](../packages/typert/registry) |
| [`skill-gis-bundled`](../packages/skill/skill-gis-bundled) | `skill` | [`skill`](../packages/skill/skill) |
| [`web-fetch-http`](../packages/web/web-fetch-http) | `web` | [`timeout`](../packages/util/timeout), [`web`](../packages/web/web) |
| [`web-search-exa`](../packages/web/web-search-exa) | `web` | [`launch-environment`](../packages/util/launch-environment), [`web`](../packages/web/web) |
| [`web-search-perplexity`](../packages/web/web-search-perplexity) | `web` | [`launch-environment`](../packages/util/launch-environment), [`web`](../packages/web/web) |
| [`spill`](../packages/spill/spill) | `spill` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`api-terminal-controller`](../packages/api/terminal-controller) | `api` | [`subprocess`](../packages/subprocess/subprocess) |
| [`attachment-local`](../packages/attachment/attachment-local) | `attachment` | [`attachment`](../packages/attachment/attachment), [`home-paths`](../packages/util/home-paths) |
| [`hmr`](../packages/boot/hmr) | `boot` | [`app-boot`](../packages/boot/app-boot), [`cmdline`](../packages/boot/cmdline) |
| [`deliverable-file-references`](../packages/deliverables/deliverable-file-references) | `deliverables` | [`system-prompt`](../packages/core/system-prompt) |
| [`experimental-forge-github`](../packages/experimental/forge-github) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`subprocess`](../packages/subprocess/subprocess) |
| [`experimental-webworker-runtime`](../packages/experimental/webworker-runtime) | `experimental` | [`client-connection`](../packages/client/connection), [`client-modules`](../packages/client/modules), [`host-webserver`](../packages/host/webserver) |
| [`plugin-recommendations`](../packages/experimental/plugin-recommendations) | `experimental` | [`llm`](../packages/llm/llm), [`skill`](../packages/skill/skill), [`typert-protocol`](../packages/typert/protocol) |
| [`skill-badge`](../packages/experimental/skill-badge) | `experimental` | [`skill`](../packages/skill/skill) |
| [`host-directory-picker-auto`](../packages/host/directory-picker-auto) | `host` | [`client-connection`](../packages/client/connection), [`client-ui-directory-picker-browse`](../packages/client/ui-directory-picker-browse), [`client-ui-directory-picker-native`](../packages/client/ui-directory-picker-native), [`host-directory-picker-browse`](../packages/host/directory-picker-browse), [`host-directory-picker-native`](../packages/host/directory-picker-native), [`host-webserver`](../packages/host/webserver) |
| [`host-frontend-static`](../packages/host/frontend-static) | `host` | [`client-connection`](../packages/client/connection), [`host-webserver`](../packages/host/webserver) |
| [`persona`](../packages/preset/persona) | `preset` | [`system-prompt`](../packages/core/system-prompt) |
| [`sandbox`](../packages/sandbox/sandbox) | `sandbox` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`sandbox-windows-acl`](../packages/sandbox/sandbox-windows-acl) | `sandbox` | [`skill`](../packages/skill/skill), [`subprocess`](../packages/subprocess/subprocess) |
| [`session-format-catalog`](../packages/session/session-format-catalog) | `session` | [`session`](../packages/core/session) |
| [`session-log-deepseek`](../packages/session/session-log-deepseek) | `session` | [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`session`](../packages/core/session) |
| [`session-persistence`](../packages/session/session-persistence) | `session` | [`brand`](../packages/util/brand), [`session`](../packages/core/session), [`timeout`](../packages/util/timeout) |
| [`session-projection`](../packages/session/session-projection) | `session` | [`session`](../packages/core/session) |
| [`settings`](../packages/settings/settings) | `settings` | [`brand`](../packages/util/brand), [`session`](../packages/core/session) |
| [`subprocess-local`](../packages/subprocess/subprocess-local) | `subprocess` | [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`otel`](../packages/telemetry/otel) | `telemetry` | [`session`](../packages/core/session) |
| [`session-snapshot`](../packages/test-support/session-snapshot) | `test-support` | [`http-proxy`](../packages/util/http-proxy), [`session`](../packages/core/session) |
| [`fs`](../packages/fs/fs) | `fs` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox) |
| [`spill-local`](../packages/spill/spill-local) | `spill` | [`spill`](../packages/spill/spill) |
| [`session-log-export`](../packages/session-query/session-log-export) | `session-query` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence) |
| [`config-editor`](../packages/boot/config-editor) | `boot` | [`app-boot`](../packages/boot/app-boot), [`hmr`](../packages/boot/hmr) |
| [`experimental-speech-to-text`](../packages/experimental/speech-to-text) | `experimental` | [`settings`](../packages/settings/settings) |
| [`experimental-translator`](../packages/experimental/translator) | `experimental` | [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`timeout`](../packages/util/timeout), [`util-values`](../packages/util/values) |
| [`gis-data-preview`](../packages/gis/data-preview) | `gis` | [`subprocess-local`](../packages/subprocess/subprocess-local) |
| [`gis-ext-earth-engine`](../packages/gis/ext-earth-engine) | `gis` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`subprocess`](../packages/subprocess/subprocess) |
| [`host-product-telemetry-otel`](../packages/host/product-telemetry-otel) | `host` | [`otel`](../packages/telemetry/otel) |
| [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime) | `ptc-runtime` | [`sandbox`](../packages/sandbox/sandbox) |
| [`sandbox-local`](../packages/sandbox/sandbox-local) | `sandbox` | [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`session`](../packages/core/session) |
| [`session-persistence-jsonl`](../packages/session/session-persistence-jsonl) | `session` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence) |
| [`session-projection-cache`](../packages/session/session-projection-cache) | `session` | [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain) |
| [`session-stats`](../packages/session/session-stats) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`session-turn-outline`](../packages/session/session-turn-outline) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`shell`](../packages/shell/shell) | `shell` | [`sandbox`](../packages/sandbox/sandbox), [`subprocess`](../packages/subprocess/subprocess) |
| [`workspace`](../packages/workspace/workspace) | `workspace` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`storage`](../packages/storage/storage), [`storage-domain`](../packages/storage/storage-domain), [`typert-protocol`](../packages/typert/protocol) |
| [`llm-deepseek`](../packages/llm/llm-deepseek) | `llm` | [`anonymous-user-id`](../packages/identity/anonymous-user-id), [`atomic-write`](../packages/util/atomic-write), [`attachment`](../packages/attachment/attachment), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`timeout`](../packages/util/timeout) |
| [`llm-pi-ai`](../packages/llm/llm-pi-ai) | `llm` | [`attachment`](../packages/attachment/attachment), [`authorization`](../packages/credentials/authorization), [`credentials`](../packages/credentials/credentials), [`fs`](../packages/fs/fs), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`timeout`](../packages/util/timeout) |
| [`agent`](../packages/core/agent) | `core` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`typert-protocol`](../packages/typert/protocol), [`util-values`](../packages/util/values), [`workspace`](../packages/workspace/workspace) |
| [`fs-local`](../packages/fs/fs-local) | `fs` | [`fs`](../packages/fs/fs) |
| [`fs-observation-policy`](../packages/fs/fs-observation-policy) | `fs` | [`fs`](../packages/fs/fs) |
| [`skill-filesystem`](../packages/skill/skill-filesystem) | `skill` | [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`skill`](../packages/skill/skill) |
| [`api-workspace-controller`](../packages/api/workspace-controller) | `api` | [`api-gateway`](../packages/api/gateway), [`client-connection`](../packages/client/connection), [`host-directory-picker`](../packages/host/directory-picker), [`session`](../packages/core/session), [`storage-domain`](../packages/storage/storage-domain), [`typert-protocol`](../packages/typert/protocol), [`workspace`](../packages/workspace/workspace) |
| [`experimental-api-speech-to-text`](../packages/experimental/api-speech-to-text) | `experimental` | [`experimental-speech-to-text`](../packages/experimental/speech-to-text), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-client-ui-cot-translation`](../packages/experimental/client-ui-cot-translation) | `experimental` | [`experimental-translator`](../packages/experimental/translator) |
| [`experimental-speech-to-text-sensevoice`](../packages/experimental/speech-to-text-sensevoice) | `experimental` | [`experimental-speech-to-text`](../packages/experimental/speech-to-text), [`subprocess`](../packages/subprocess/subprocess) |
| [`hook-protocol`](../packages/experimental/hook-protocol) | `experimental` | [`session`](../packages/core/session), [`shell`](../packages/shell/shell) |
| [`gis-agent-context`](../packages/gis/agent-context) | `gis` | [`fs`](../packages/fs/fs), [`session`](../packages/core/session) |
| [`bash-local`](../packages/shell/bash-local) | `shell` | [`shell`](../packages/shell/shell), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`pwsh-local`](../packages/shell/pwsh-local) | `shell` | [`shell`](../packages/shell/shell), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`llm-deepseek-api-key`](../packages/llm/llm-deepseek-api-key) | `llm` | [`credentials`](../packages/credentials/credentials), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`llm-deepseek`](../packages/llm/llm-deepseek) |
| [`llm-retry`](../packages/llm/llm-retry) | `llm` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`timeout`](../packages/util/timeout) |
| [`agent-default-model`](../packages/core/agent-default-model) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm) |
| [`goal`](../packages/goal/goal) | `goal` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`typert-protocol`](../packages/typert/protocol) |
| [`file-reference`](../packages/context/file-reference) | `context` | [`agent`](../packages/core/agent) |
| [`harness-dev-context`](../packages/context/harness-dev-context) | `context` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`time-context`](../packages/context/time-context) | `context` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`util-time`](../packages/util/time) |
| [`tmux-context`](../packages/context/tmux-context) | `context` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`shell`](../packages/shell/shell) |
| [`deepseek-account`](../packages/credentials/deepseek-account) | `credentials` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`util-values`](../packages/util/values) |
| [`commands`](../packages/interaction/commands) | `interaction` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`user-approval`](../packages/interaction/user-approval) | `interaction` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`user-questions`](../packages/interaction/user-questions) | `interaction` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`typert-protocol`](../packages/typert/protocol) |
| [`jobs`](../packages/jobs/jobs) | `jobs` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`session`](../packages/core/session), [`workspace`](../packages/workspace/workspace) |
| [`sandbox-policy`](../packages/sandbox/sandbox-policy) | `sandbox` | [`agent`](../packages/core/agent), [`sandbox`](../packages/sandbox/sandbox), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`session-telemetry`](../packages/session/session-telemetry) | `session` | [`agent`](../packages/core/agent), [`session`](../packages/core/session) |
| [`session-title`](../packages/session/session-title) | `session` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`working-directory`](../packages/session/working-directory) | `session` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt) |
| [`terminal`](../packages/terminal/terminal) | `terminal` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand) |
| [`loader-smoke`](../packages/test-support/loader-smoke) | `test-support` | [`agent`](../packages/core/agent), [`http-proxy`](../packages/util/http-proxy), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`workflow`](../packages/workflow/workflow) | `workflow` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`llm-deepseek-account`](../packages/llm/llm-deepseek-account) | `llm` | [`deepseek-account`](../packages/credentials/deepseek-account), [`launch-environment`](../packages/util/launch-environment), [`llm`](../packages/llm/llm), [`llm-deepseek`](../packages/llm/llm-deepseek) |
| [`tools`](../packages/core/tools) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`user-approval`](../packages/interaction/user-approval) |
| [`command-goal`](../packages/goal/command-goal) | `goal` | [`commands`](../packages/interaction/commands), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm) |
| [`fs-sandbox`](../packages/fs/fs-sandbox) | `fs` | [`fs`](../packages/fs/fs), [`fs-local`](../packages/fs/fs-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy) |
| [`web-deepseek-api`](../packages/web/web-deepseek-api) | `web` | [`agent`](../packages/core/agent), [`credentials`](../packages/credentials/credentials), [`deepseek-account`](../packages/credentials/deepseek-account), [`launch-environment`](../packages/util/launch-environment), [`session`](../packages/core/session), [`web`](../packages/web/web) |
| [`web-search-deepseek`](../packages/web/web-search-deepseek) | `web` | [`agent`](../packages/core/agent), [`credentials`](../packages/credentials/credentials), [`deepseek-account`](../packages/credentials/deepseek-account), [`launch-environment`](../packages/util/launch-environment), [`session`](../packages/core/session), [`web`](../packages/web/web) |
| [`api-account-controller`](../packages/api/account-controller) | `api` | [`agent`](../packages/core/agent), [`deepseek-account`](../packages/credentials/deepseek-account), [`typert-protocol`](../packages/typert/protocol) |
| [`compaction`](../packages/compaction/compaction) | `compaction` | [`brand`](../packages/util/brand), [`commands`](../packages/interaction/commands), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`deepseek-account-platform`](../packages/credentials/deepseek-account-platform) | `credentials` | [`authorization`](../packages/credentials/authorization), [`credentials`](../packages/credentials/credentials), [`deepseek-account`](../packages/credentials/deepseek-account), [`host-webserver`](../packages/host/webserver) |
| [`experimental-ptc-runtime-python`](../packages/experimental/ptc-runtime-python) | `experimental` | [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`timeout`](../packages/util/timeout), [`util-values`](../packages/util/values) |
| [`experimental-worktree`](../packages/experimental/worktree) | `experimental` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`working-directory`](../packages/session/working-directory) |
| [`command-feedback`](../packages/feedback/command-feedback) | `feedback` | [`anonymous-user-id`](../packages/identity/anonymous-user-id), [`commands`](../packages/interaction/commands), [`session`](../packages/core/session), [`typert-protocol`](../packages/typert/protocol) |
| [`gis-job-management`](../packages/gis/job-management) | `gis` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`session`](../packages/core/session) |
| [`permission-presets`](../packages/interaction/permission-presets) | `interaction` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`shell`](../packages/shell/shell), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval) |
| [`jobs-local`](../packages/jobs/jobs-local) | `jobs` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`scope`](../packages/core/scope), [`timeout`](../packages/util/timeout) |
| [`ptc-runtime-node`](../packages/ptc-runtime/ptc-runtime-node) | `ptc-runtime` | [`fs`](../packages/fs/fs), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`session-title-llm`](../packages/session/session-title-llm) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`timeout`](../packages/util/timeout) |
| [`bash-sandbox`](../packages/shell/bash-sandbox) | `shell` | [`bash-local`](../packages/shell/bash-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell) |
| [`pwsh-sandbox`](../packages/shell/pwsh-sandbox) | `shell` | [`pwsh-local`](../packages/shell/pwsh-local), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell) |
| [`terminal-bash`](../packages/terminal/terminal-bash) | `terminal` | [`agent`](../packages/core/agent), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`terminal`](../packages/terminal/terminal), [`working-directory`](../packages/session/working-directory) |
| [`agent-loop`](../packages/core/agent-loop) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`agent-tool-presentation`](../packages/core/agent-tool-presentation) | `core` | [`tools`](../packages/core/tools) |
| [`tool-executor-native`](../packages/core/tool-executor-native) | `core` | [`tools`](../packages/core/tools) |
| [`tool-executor-ptc`](../packages/core/tool-executor-ptc) | `core` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-goal`](../packages/goal/tool-goal) | `goal` | [`agent`](../packages/core/agent), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`tool-fs`](../packages/fs/tool-fs) | `fs` | [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-fs-search`](../packages/fs/tool-fs-search) | `fs` | [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`spill`](../packages/spill/spill), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-str-replace-editor`](../packages/fs/tool-str-replace-editor) | `fs` | [`fs`](../packages/fs/fs), [`output-retention`](../packages/util/output-retention), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`tools`](../packages/core/tools) |
| [`tool-skill`](../packages/skill/tool-skill) | `skill` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`skill`](../packages/skill/skill), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-workspace-dependencies`](../packages/skill/tool-workspace-dependencies) | `skill` | [`tools`](../packages/core/tools) |
| [`tool-web`](../packages/web/tool-web) | `web` | [`llm`](../packages/llm/llm), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`web`](../packages/web/web) |
| [`tool-todo`](../packages/todo/tool-todo) | `todo` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`tools`](../packages/core/tools) |
| [`plan-mode`](../packages/plan/plan-mode) | `plan` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-questions`](../packages/interaction/user-questions) |
| [`command-compact`](../packages/compaction/command-compact) | `compaction` | [`commands`](../packages/interaction/commands), [`compaction`](../packages/compaction/compaction) |
| [`compaction-image-offload`](../packages/compaction/compaction-image-offload) | `compaction` | [`agent`](../packages/core/agent), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`agent-instructions`](../packages/context/agent-instructions) | `context` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`home-paths`](../packages/util/home-paths), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`file-reference-local`](../packages/context/file-reference-local) | `context` | [`agent`](../packages/core/agent), [`file-reference`](../packages/context/file-reference), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-present`](../packages/deliverables/tool-present) | `deliverables` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`workspace-changes`](../packages/deliverables/workspace-changes) | `deliverables` | [`agent`](../packages/core/agent), [`fs`](../packages/fs/fs), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`action-cards`](../packages/experimental/action-cards) | `experimental` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`creation-recommendations`](../packages/experimental/creation-recommendations) | `experimental` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`skill`](../packages/skill/skill), [`tools`](../packages/core/tools) |
| [`experimental-client-ui-forge`](../packages/experimental/client-ui-forge) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`experimental-worktree`](../packages/experimental/worktree), [`fs`](../packages/fs/fs), [`session`](../packages/core/session), [`timeout`](../packages/util/timeout) |
| [`experimental-tool-worktree`](../packages/experimental/tool-worktree) | `experimental` | [`experimental-worktree`](../packages/experimental/worktree), [`tools`](../packages/core/tools) |
| [`hooks-codex`](../packages/experimental/hooks-codex) | `experimental` | [`agent`](../packages/core/agent), [`hook-protocol`](../packages/experimental/hook-protocol), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`session-title-all-prompts-llm`](../packages/experimental/session-title-all-prompts-llm) | `experimental` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`session-title-llm`](../packages/session/session-title-llm) |
| [`tool-terminal`](../packages/experimental/tool-terminal) | `experimental` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`system-prompt`](../packages/core/system-prompt), [`terminal`](../packages/terminal/terminal), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`cordis-host-runner`](../packages/extensions/cordis-host-runner) | `extensions` | [`agent`](../packages/core/agent), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`message-feedback`](../packages/feedback/message-feedback) | `feedback` | [`brand`](../packages/util/brand), [`command-feedback`](../packages/feedback/command-feedback), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`typert-protocol`](../packages/typert/protocol) |
| [`gis-3d-analysis`](../packages/gis/3d-analysis) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-conversion`](../packages/gis/3d-conversion) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-digital-twin`](../packages/gis/3d-digital-twin) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-modeling`](../packages/gis/3d-modeling) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-scene`](../packages/gis/3d-scene) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-tiles`](../packages/gis/3d-tiles) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-3d-web`](../packages/gis/3d-web) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-agent-planning`](../packages/gis/agent-planning) | `gis` | [`agent`](../packages/core/agent), [`tools`](../packages/core/tools) |
| [`gis-agent-plugin-creation`](../packages/gis/agent-plugin-creation) | `gis` | [`agent`](../packages/core/agent), [`tools`](../packages/core/tools) |
| [`gis-coordinate`](../packages/gis/coordinate) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-data-workspace`](../packages/gis/data-workspace) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`tools`](../packages/core/tools) |
| [`gis-delivery-export`](../packages/gis/delivery-export) | `gis` | [`api-workspace-files`](../packages/api/workspace-files), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session-persistence`](../packages/session/session-persistence), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-colmap`](../packages/gis/ext-colmap) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-gdal-ogr`](../packages/gis/ext-gdal-ogr) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-grass-gis`](../packages/gis/ext-grass-gis) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-ogc-processes`](../packages/gis/ext-ogc-processes) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-opendronemap`](../packages/gis/ext-opendronemap) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-otb`](../packages/gis/ext-otb) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-pdal`](../packages/gis/ext-pdal) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-postgis`](../packages/gis/ext-postgis) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-qgis-processing`](../packages/gis/ext-qgis-processing) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-rtklib`](../packages/gis/ext-rtklib) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-saga-gis`](../packages/gis/ext-saga-gis) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-ext-whitebox`](../packages/gis/ext-whitebox) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-geodesy-reference`](../packages/gis/geodesy-reference) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-gnss-processing`](../packages/gis/gnss-processing) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-hydro-flood`](../packages/gis/hydro-flood) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-hydro-terrainflow`](../packages/gis/hydro-terrainflow) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-hydro-watershed`](../packages/gis/hydro-watershed) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-io-convert`](../packages/gis/io-convert) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-assets`](../packages/gis/map-assets) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-compliance`](../packages/gis/map-compliance) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-layout`](../packages/gis/map-layout) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-production`](../packages/gis/map-production) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-statistics`](../packages/gis/map-statistics) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-map-styling`](../packages/gis/map-styling) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`tools`](../packages/core/tools) |
| [`gis-metadata-index`](../packages/gis/metadata-index) | `gis` | [`tools`](../packages/core/tools) |
| [`gis-network-access`](../packages/gis/network-access) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-network-build`](../packages/gis/network-build) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-network-route`](../packages/gis/network-route) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-photo-camera`](../packages/gis/photo-camera) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-photo-ortho`](../packages/gis/photo-ortho) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-photo-quality`](../packages/gis/photo-quality) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-photo-reconstruction`](../packages/gis/photo-reconstruction) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-photo-solver`](../packages/gis/photo-solver) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-pointcloud-io`](../packages/gis/pointcloud-io) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-pointcloud-processing`](../packages/gis/pointcloud-processing) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-pointcloud-surface`](../packages/gis/pointcloud-surface) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-project-session`](../packages/gis/project-session) | `gis` | [`api-workspace-files`](../packages/api/workspace-files), [`fs-local`](../packages/fs/fs-local), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`storage-domain`](../packages/storage/storage-domain), [`tools`](../packages/core/tools), [`workspace`](../packages/workspace/workspace) |
| [`gis-provenance-evidence`](../packages/gis/provenance-evidence) | `gis` | [`api-workspace-files`](../packages/api/workspace-files), [`fs`](../packages/fs/fs), [`session-persistence`](../packages/session/session-persistence), [`tools`](../packages/core/tools) |
| [`gis-raster-algebra`](../packages/gis/raster-algebra) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-raster-classification`](../packages/gis/raster-classification) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-raster-grid`](../packages/gis/raster-grid) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-raster-io`](../packages/gis/raster-io) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-raster-statistics`](../packages/gis/raster-statistics) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-agriculture`](../packages/gis/rs-app-agriculture) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-atmosphere`](../packages/gis/rs-app-atmosphere) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-coastal-ocean`](../packages/gis/rs-app-coastal-ocean) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-cryosphere`](../packages/gis/rs-app-cryosphere) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-ecosystem`](../packages/gis/rs-app-ecosystem) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-flood`](../packages/gis/rs-app-flood) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-forestry`](../packages/gis/rs-app-forestry) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-geohazard`](../packages/gis/rs-app-geohazard) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-geology`](../packages/gis/rs-app-geology) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-inland-water`](../packages/gis/rs-app-inland-water) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-landcover`](../packages/gis/rs-app-landcover) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-soil`](../packages/gis/rs-app-soil) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-urban`](../packages/gis/rs-app-urban) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-vegetation`](../packages/gis/rs-app-vegetation) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-app-wildfire`](../packages/gis/rs-app-wildfire) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-change`](../packages/gis/rs-change) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-classification`](../packages/gis/rs-classification) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-detection`](../packages/gis/rs-detection) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-geometric`](../packages/gis/rs-geometric) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-hyperspectral`](../packages/gis/rs-hyperspectral) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`tools`](../packages/core/tools) |
| [`gis-rs-lidar`](../packages/gis/rs-lidar) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-products`](../packages/gis/rs-products) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`tools`](../packages/core/tools) |
| [`gis-rs-quality`](../packages/gis/rs-quality) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-radiometry`](../packages/gis/rs-radiometry) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-sar`](../packages/gis/rs-sar) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-segmentation`](../packages/gis/rs-segmentation) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-spatial-features`](../packages/gis/rs-spatial-features) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-spectral`](../packages/gis/rs-spectral) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-thermal`](../packages/gis/rs-thermal) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-rs-time-series`](../packages/gis/rs-time-series) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-schema-clean`](../packages/gis/schema-clean) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-spatial-db`](../packages/gis/spatial-db) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-stat-interpolation`](../packages/gis/stat-interpolation) | `gis` | [`api-workspace-files`](../packages/api/workspace-files), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-stat-pattern`](../packages/gis/stat-pattern) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-stat-regression`](../packages/gis/stat-regression) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-survey-adjustment`](../packages/gis/survey-adjustment) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-survey-engineering`](../packages/gis/survey-engineering) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-temporal-query`](../packages/gis/temporal-query) | `gis` | [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-terrain-derivatives`](../packages/gis/terrain-derivatives) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-terrain-surface-model`](../packages/gis/terrain-surface-model) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-terrain-visibility`](../packages/gis/terrain-visibility) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-time-cube`](../packages/gis/time-cube) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-trajectory`](../packages/gis/trajectory) | `gis` | [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-vector-geometry`](../packages/gis/vector-geometry) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-vector-overlay`](../packages/gis/vector-overlay) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-vector-spatial-join`](../packages/gis/spatial-join) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`gis-vector-topology`](../packages/gis/vector-topology) | `gis` | [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools) |
| [`repeat-tool-reminder`](../packages/guard/repeat-tool-reminder) | `guard` | [`agent`](../packages/core/agent), [`tools`](../packages/core/tools) |
| [`tool-call-timeout-policy`](../packages/guard/timeout-policy) | `guard` | [`llm`](../packages/llm/llm), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`tool-ask-user`](../packages/interaction/tool-ask-user) | `interaction` | [`agent`](../packages/core/agent), [`tools`](../packages/core/tools), [`user-questions`](../packages/interaction/user-questions) |
| [`tool-jobs`](../packages/jobs/tool-jobs) | `jobs` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`mcp-qgis-desktop`](../packages/mcp/mcp-qgis-desktop) | `mcp` | [`tools`](../packages/core/tools) |
| [`mcp-resources`](../packages/mcp/mcp-resources) | `mcp` | [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`agent-preset-registry`](../packages/preset/agent-preset-registry) | `preset` | [`agent`](../packages/core/agent), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`settings`](../packages/settings/settings), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`session-checkpoint-policy`](../packages/session/session-checkpoint-policy) | `session` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`tools`](../packages/core/tools) |
| [`session-title-first-prompt-llm`](../packages/session/session-title-first-prompt-llm) | `session` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`session-title-llm`](../packages/session/session-title-llm) |
| [`tool-working-directory`](../packages/session/tool-working-directory) | `session` | [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`shell-env`](../packages/shell/shell-env) | `shell` | [`app-boot`](../packages/boot/app-boot), [`home-paths`](../packages/util/home-paths), [`shell`](../packages/shell/shell), [`tools`](../packages/core/tools) |
| [`tool-bash-persistent`](../packages/shell/tool-bash-persistent) | `shell` | [`agent`](../packages/core/agent), [`output-retention`](../packages/util/output-retention), [`terminal`](../packages/terminal/terminal), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-pwsh-persistent`](../packages/shell/tool-pwsh-persistent) | `shell` | [`agent`](../packages/core/agent), [`output-retention`](../packages/util/output-retention), [`terminal`](../packages/terminal/terminal), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`llm-replay`](../packages/test-support/llm-replay) | `test-support` | [`compaction`](../packages/compaction/compaction), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`llm`](../packages/llm/llm), [`session`](../packages/core/session) |
| [`tool-testkit`](../packages/test-support/tool-testkit) | `test-support` | [`llm`](../packages/llm/llm), [`tools`](../packages/core/tools) |
| [`tool-workflow`](../packages/workflow/tool-workflow) | `workflow` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow) |
| [`plugin-package-inventory-deepseek`](../packages/llm/plugin-package-inventory-deepseek) | `llm` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`deepseek-llm-api-extensions`](../packages/llm/deepseek-llm-api-extensions), [`session`](../packages/core/session) |
| [`token-meter`](../packages/llm/token-meter) | `llm` | [`compaction`](../packages/compaction/compaction), [`compaction-image-offload`](../packages/compaction/compaction-image-offload), [`llm`](../packages/llm/llm), [`llm-retry`](../packages/llm/llm-retry), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection) |
| [`session-query`](../packages/session-query/session-query) | `session-query` | [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-title`](../packages/session/session-title), [`tool-todo`](../packages/todo/tool-todo) |
| [`api-settings-controller`](../packages/api/settings-controller) | `api` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`credentials`](../packages/credentials/credentials), [`native-command`](../packages/util/native-command), [`session`](../packages/core/session), [`settings`](../packages/settings/settings), [`typert-protocol`](../packages/typert/protocol) |
| [`web-app`](../packages/bundle/web-app) | `bundle` | [`shell-env`](../packages/shell/shell-env) |
| [`experimental-auto-review`](../packages/experimental/auto-review) | `experimental` | [`agent`](../packages/core/agent), [`agent-instructions`](../packages/context/agent-instructions), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`session`](../packages/core/session), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`experimental-forge-session`](../packages/experimental/forge-session) | `experimental` | [`experimental-forge`](../packages/experimental/forge), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`tools`](../packages/core/tools) |
| [`webhook`](../packages/experimental/webhook) | `experimental` | [`agent`](../packages/core/agent), [`agent-default-model`](../packages/core/agent-default-model), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`session`](../packages/core/session), [`session-title`](../packages/session/session-title), [`workspace`](../packages/workspace/workspace) |
| [`tool-cordis`](../packages/extensions/tool-cordis) | `extensions` | [`agent`](../packages/core/agent), [`app-boot`](../packages/boot/app-boot), [`cordis-host-runner`](../packages/extensions/cordis-host-runner), [`tools`](../packages/core/tools) |
| [`host-plugin-inventory`](../packages/host/plugin-inventory) | `host` | [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`brand`](../packages/util/brand), [`typert-protocol`](../packages/typert/protocol) |
| [`mcp-client`](../packages/mcp/mcp-client) | `mcp` | [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`mcp-resources`](../packages/mcp/mcp-resources), [`scope`](../packages/core/scope), [`subprocess`](../packages/subprocess/subprocess), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`agent-preset`](../packages/preset/agent-preset) | `preset` | [`agent-preset-registry`](../packages/preset/agent-preset-registry) |
| [`session-telemetry-otel`](../packages/session/session-telemetry-otel) | `session` | [`anonymous-user-id`](../packages/identity/anonymous-user-id), [`command-feedback`](../packages/feedback/command-feedback), [`llm`](../packages/llm/llm), [`message-feedback`](../packages/feedback/message-feedback), [`otel`](../packages/telemetry/otel), [`session`](../packages/core/session), [`session-telemetry`](../packages/session/session-telemetry) |
| [`tool-bash`](../packages/shell/tool-bash) | `shell` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`tool-pwsh`](../packages/shell/tool-pwsh) | `shell` | [`agent`](../packages/core/agent), [`jobs`](../packages/jobs/jobs), [`llm`](../packages/llm/llm), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`shell`](../packages/shell/shell), [`shell-env`](../packages/shell/shell-env), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`user-approval`](../packages/interaction/user-approval), [`working-directory`](../packages/session/working-directory) |
| [`agent-loop-testkit`](../packages/test-support/agent-loop-testkit) | `test-support` | [`agent`](../packages/core/agent), [`agent-loop`](../packages/core/agent-loop), [`fs-local`](../packages/fs/fs-local), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`subagent`](../packages/subagent/subagent) | `subagent` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-query`](../packages/session-query/session-query), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval), [`util-time`](../packages/util/time), [`working-directory`](../packages/session/working-directory), [`workspace`](../packages/workspace/workspace) |
| [`spill-policy`](../packages/spill/spill-policy) | `spill` | [`attachment`](../packages/attachment/attachment), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`spill`](../packages/spill/spill), [`token-meter`](../packages/llm/token-meter), [`tools`](../packages/core/tools) |
| [`session-query-sqlite`](../packages/session-query/session-query-sqlite) | `session-query` | [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-query`](../packages/session-query/session-query) |
| [`acp`](../packages/acp/acp) | `acp` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`llm`](../packages/llm/llm), [`mcp-client`](../packages/mcp/mcp-client), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`token-meter`](../packages/llm/token-meter), [`user-approval`](../packages/interaction/user-approval) |
| [`plugin-manager`](../packages/boot/plugin-manager) | `boot` | [`brand`](../packages/util/brand), [`hmr`](../packages/boot/hmr), [`host-plugin-inventory`](../packages/host/plugin-inventory), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-approval`](../packages/interaction/user-approval) |
| [`compaction-tool-result-pruner`](../packages/compaction/compaction-tool-result-pruner) | `compaction` | [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`token-meter`](../packages/llm/token-meter) |
| [`experimental-claude-code-mods`](../packages/experimental/claude-code-mods) | `experimental` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`storage-domain`](../packages/storage/storage-domain), [`subprocess`](../packages/subprocess/subprocess), [`token-meter`](../packages/llm/token-meter), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`user-questions`](../packages/interaction/user-questions), [`working-directory`](../packages/session/working-directory) |
| [`tool-session-query`](../packages/experimental/tool-session-query) | `experimental` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-query`](../packages/session-query/session-query), [`system-prompt`](../packages/core/system-prompt), [`timeout`](../packages/util/timeout), [`tools`](../packages/core/tools) |
| [`webhook-github`](../packages/experimental/webhook-github) | `experimental` | [`credentials`](../packages/credentials/credentials), [`host-webserver`](../packages/host/webserver), [`session`](../packages/core/session), [`webhook`](../packages/experimental/webhook) |
| [`gis-plugin-catalog`](../packages/gis/plugin-catalog) | `gis` | [`app-boot`](../packages/boot/app-boot), [`host-plugin-inventory`](../packages/host/plugin-inventory), [`tools`](../packages/core/tools) |
| [`goal-round-driver`](../packages/goal/goal-round-driver) | `goal` | [`agent`](../packages/core/agent), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent) |
| [`subagent-acp`](../packages/subagent/subagent-acp) | `subagent` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-claude-code`](../packages/subagent/subagent-claude-code) | `subagent` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-codex`](../packages/subagent/subagent-codex) | `subagent` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess), [`timeout`](../packages/util/timeout) |
| [`subagent-fork-in-process`](../packages/subagent/subagent-fork-in-process) | `subagent` | [`agent`](../packages/core/agent), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent) |
| [`subagent-spawn-in-process`](../packages/subagent/subagent-spawn-in-process) | `subagent` | [`subagent`](../packages/subagent/subagent) |
| [`tool-subagent`](../packages/subagent/tool-subagent) | `subagent` | [`agent`](../packages/core/agent), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`tool-subagent-control`](../packages/subagent/tool-subagent-control) | `subagent` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools) |
| [`api-session-controller`](../packages/api/session-controller) | `api` | [`agent`](../packages/core/agent), [`agent-default-model`](../packages/core/agent-default-model), [`agent-preset-registry`](../packages/preset/agent-preset-registry), [`api-gateway`](../packages/api/gateway), [`attachment`](../packages/attachment/attachment), [`client-connection`](../packages/client/connection), [`client-file-upload`](../packages/client/file-upload), [`commands`](../packages/interaction/commands), [`credentials`](../packages/credentials/credentials), [`file-reference`](../packages/context/file-reference), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`native-command`](../packages/util/native-command), [`scope`](../packages/core/scope), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-query`](../packages/session-query/session-query), [`session-title`](../packages/session/session-title), [`settings`](../packages/settings/settings), [`skill`](../packages/skill/skill), [`subagent`](../packages/subagent/subagent), [`typert-protocol`](../packages/typert/protocol), [`typert-registry`](../packages/typert/registry), [`util-time`](../packages/util/time), [`util-values`](../packages/util/values), [`util-workspace-path`](../packages/util/workspace-path), [`working-directory`](../packages/session/working-directory), [`workspace`](../packages/workspace/workspace) |
| [`plugin-market`](../packages/boot/plugin-market) | `boot` | [`plugin-manager`](../packages/boot/plugin-manager), [`settings`](../packages/settings/settings), [`subprocess`](../packages/subprocess/subprocess), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol) |
| [`headless`](../packages/bundle/headless) | `bundle` | [`agent`](../packages/core/agent), [`agent-default-model`](../packages/core/agent-default-model), [`fs`](../packages/fs/fs), [`llm`](../packages/llm/llm), [`permission-presets`](../packages/interaction/permission-presets), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`session-query`](../packages/session-query/session-query), [`subagent`](../packages/subagent/subagent), [`user-approval`](../packages/interaction/user-approval) |
| [`compaction-basic`](../packages/compaction/compaction-basic) | `compaction` | [`agent`](../packages/core/agent), [`commands`](../packages/interaction/commands), [`compaction`](../packages/compaction/compaction), [`compaction-tool-result-pruner`](../packages/compaction/compaction-tool-result-pruner), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`token-meter`](../packages/llm/token-meter) |
| [`session-reference`](../packages/context/session-reference) | `context` | [`agent`](../packages/core/agent), [`compaction`](../packages/compaction/compaction), [`llm`](../packages/llm/llm), [`output-retention`](../packages/util/output-retention), [`session`](../packages/core/session), [`session-projection`](../packages/session/session-projection), [`session-projection-cache`](../packages/session/session-projection-cache), [`session-query`](../packages/session-query/session-query), [`session-title`](../packages/session/session-title), [`spill`](../packages/spill/spill), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`typert-protocol`](../packages/typert/protocol) |
| [`experimental-agent-team`](../packages/experimental/agent-team) | `experimental` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`subagent`](../packages/subagent/subagent) |
| [`experimental-subagent-oar`](../packages/experimental/subagent-oar) | `experimental` | [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess) |
| [`experimental-tool-subagent-oar`](../packages/experimental/tool-subagent-oar) | `experimental` | [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools) |
| [`hooks-claude-code`](../packages/experimental/hooks-claude-code) | `experimental` | [`agent`](../packages/core/agent), [`hook-protocol`](../packages/experimental/hook-protocol), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`working-directory`](../packages/session/working-directory) |
| [`tool-ralph`](../packages/experimental/tool-ralph) | `experimental` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow) |
| [`gis-agent-tool-discovery`](../packages/gis/agent-tool-discovery) | `gis` | [`agent`](../packages/core/agent), [`gis-plugin-catalog`](../packages/gis/plugin-catalog), [`tools`](../packages/core/tools) |
| [`gis-plugin-activation`](../packages/gis/plugin-activation) | `gis` | [`app-boot`](../packages/boot/app-boot), [`host-plugin-inventory`](../packages/host/plugin-inventory), [`plugin-manager`](../packages/boot/plugin-manager), [`session`](../packages/core/session) |
| [`sdk-protocol`](../packages/sdk/protocol) | `sdk` | [`commands`](../packages/interaction/commands), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`user-questions`](../packages/interaction/user-questions) |
| [`workflow-ptc`](../packages/workflow/workflow-ptc) | `workflow` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`ptc-runtime`](../packages/ptc-runtime/ptc-runtime), [`sandbox`](../packages/sandbox/sandbox), [`sandbox-policy`](../packages/sandbox/sandbox-policy), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`workflow`](../packages/workflow/workflow), [`working-directory`](../packages/session/working-directory) |
| [`experimental-tool-agent-team`](../packages/experimental/tool-agent-team) | `experimental` | [`agent`](../packages/core/agent), [`experimental-agent-team`](../packages/experimental/agent-team), [`session`](../packages/core/session), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`schedule`](../packages/schedule/schedule) | `schedule` | [`agent`](../packages/core/agent), [`api-session-controller`](../packages/api/session-controller), [`brand`](../packages/util/brand), [`llm`](../packages/llm/llm), [`session`](../packages/core/session), [`session-persistence`](../packages/session/session-persistence), [`session-projection`](../packages/session/session-projection), [`storage-domain`](../packages/storage/storage-domain), [`subagent`](../packages/subagent/subagent), [`tools`](../packages/core/tools), [`typert-protocol`](../packages/typert/protocol), [`util-time`](../packages/util/time), [`workspace`](../packages/workspace/workspace) |
| [`sdk-client`](../packages/sdk/client) | `sdk` | [`llm`](../packages/llm/llm), [`sdk-protocol`](../packages/sdk/protocol), [`session`](../packages/core/session) |
| [`client-test-runtime`](../packages/test-support/client-runtime) | `test-support` | [`api-gateway`](../packages/api/gateway), [`api-session-controller`](../packages/api/session-controller), [`api-workspace-controller`](../packages/api/workspace-controller), [`attachment`](../packages/attachment/attachment), [`client-connection`](../packages/client/connection), [`client-hmr`](../packages/client/hmr), [`client-modules`](../packages/client/modules), [`client-store`](../packages/client/store), [`client-ui-chat`](../packages/client/ui-chat), [`client-ui-context-menu`](../packages/client/ui-context-menu), [`client-ui-conversation`](../packages/client/ui-conversation), [`client-ui-renderer`](../packages/client/ui-renderer), [`client-ui-session`](../packages/client/ui-session), [`client-ui-settings`](../packages/client/ui-settings), [`client-ui-slots`](../packages/client/ui-slots), [`client-web`](../packages/client/web), [`remote-mock`](../packages/test-support/remote-mock), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`typert-protocol`](../packages/typert/protocol) |
| [`subagent-dsh-sdk`](../packages/subagent/subagent-dsh-sdk) | `subagent` | [`agent`](../packages/core/agent), [`llm`](../packages/llm/llm), [`sdk-client`](../packages/sdk/client), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`subprocess`](../packages/subprocess/subprocess) |
| [`tool-schedule`](../packages/schedule/tool-schedule) | `schedule` | [`llm`](../packages/llm/llm), [`schedule`](../packages/schedule/schedule), [`subagent`](../packages/subagent/subagent), [`system-prompt`](../packages/core/system-prompt), [`tools`](../packages/core/tools) |
| [`sdk-jsonrpc-server`](../packages/sdk/server) | `sdk` | [`agent`](../packages/core/agent), [`attachment`](../packages/attachment/attachment), [`commands`](../packages/interaction/commands), [`goal`](../packages/goal/goal), [`llm`](../packages/llm/llm), [`llm-deepseek-api-key`](../packages/llm/llm-deepseek-api-key), [`schedule`](../packages/schedule/schedule), [`scope`](../packages/core/scope), [`sdk-protocol`](../packages/sdk/protocol), [`session`](../packages/core/session), [`subagent`](../packages/subagent/subagent), [`user-approval`](../packages/interaction/user-approval), [`user-questions`](../packages/interaction/user-questions), [`working-directory`](../packages/session/working-directory) |
<!-- END GENERATED module-graph:packages -->
