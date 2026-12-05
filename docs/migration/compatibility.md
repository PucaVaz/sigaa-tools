# Compatibility and acceptance matrix

Inventory rechecked at reference: 67 modules, 13,264 lines, 60 test files, 74 HTML fixtures, 29 MCP tool decorators, 25 listed CLI commands/subcommands. Pending means not ported or validated; no complete migration claim.

| Surface | Capability | Evidence status |
|---|---|---|
| CLI | `login` | Partial: ALTCHA v2 challenge solving (CPU/Metal/CUDA) and UFPB password-login flow ported and verified against mock HTTP; OS keyring and CLI subcommand pending |
| CLI | `init` | Pending |
| CLI | `sync` | Pending |
| CLI | `classes` | Pending |
| CLI | `grades` | Pending |
| CLI | `curriculum` | Pending |
| CLI | `cra` | Pending |
| CLI | `extensao` | Pending |
| CLI | `selecao-extensao` | Pending |
| CLI | `sipac` | Pending |
| CLI | `process` | Pending |
| CLI | `search` | Pending |
| CLI | `deadlines` | Partial: built/installed JSON and class filter verified; explicit DB only; text and remaining flag edge cases not exhaustively tested |
| CLI | `ics` | Pending |
| CLI | `matricula` | Pending |
| CLI | `historico` | Pending |
| CLI | `declaracao-vinculo` | Pending |
| CLI | `atestado-matricula` | Pending |
| CLI | `news` | Pending |
| CLI | `materials` | Pending |
| CLI | `attendance` | Pending |
| CLI | `plan` | Pending |
| CLI | `classmates` | Pending |
| CLI | `whatsnew` | Pending |
| CLI | `watch` | Pending |
| MCP | `sigaa_list_classes` | Pending |
| MCP | `sigaa_list_professors` | Pending |
| MCP | `sigaa_list_news` | Pending |
| MCP | `sigaa_get_news_body` | Pending |
| MCP | `sigaa_list_materials` | Pending |
| MCP | `sigaa_download_material` | Pending |
| MCP | `sigaa_get_schedule` | Pending |
| MCP | `sigaa_list_grades` | Pending |
| MCP | `sigaa_get_cra` | Pending |
| MCP | `sigaa_get_curriculum` | Pending |
| MCP | `sigaa_list_extension_participations` | Pending |
| MCP | `sigaa_search_extension_opportunities` | Pending |
| MCP | `sigaa_apply_extension_selection` | Excluded from current read-only slice; no university writes |
| MCP | `sipac_get_public_process` | Pending |
| MCP | `sipac_search_public_processes` | Pending |
| MCP | `sigaa_get_turma_grades` | Pending |
| MCP | `sigaa_get_attendance` | Pending |
| MCP | `sigaa_get_course_plan` | Pending |
| MCP | `sigaa_find_classmate` | Pending |
| MCP | `sigaa_list_deadlines` | Partial: real stdio, nullable filter and Python result shape verified; other edge cases pending |
| MCP | `sigaa_get_tarefa_body` | Pending |
| MCP | `sigaa_download_tarefa_anexo` | Pending |
| MCP | `sigaa_export_ics` | Pending |
| MCP | `sigaa_whats_new` | Pending |
| MCP | `sigaa_download_historico` | Pending |
| MCP | `sigaa_download_declaracao_vinculo` | Pending |
| MCP | `sigaa_download_atestado_matricula` | Pending |
| MCP | `sigaa_matricula_open_turmas` | Pending |
| MCP | `sigaa_sync` | Pending |


| Cross-cutting | Status |
|---|---|
| UFPB/UFG portal capability | Offline gate only, no live evidence |
| UFCG provisional | Rejected by offline gate, test exercised CLI |
| CPU, Metal, CUDA challenge mechanisms | CPU ported and verified (including Python cross-runtime byte-for-byte parity); Metal native N-API addon ported and live-verified on Apple Silicon; CUDA N-API addon ported with host-compiled kernel verification (live NVIDIA device test pending NVIDIA hardware) |
| SQLite | Writable store ported: reference schema, additive migrations with pre-migration backup, all repository operations, `sync_run`, `watch_state`; verified both ways against the Python reference on disposable stores. Surfaces still use explicit-path read-only readers until wired |
| Watch/unread | Not ported |
| Mock UFPB HTTP fixture server | Loopback mock HTTP server verified for UFPB login/ALTCHA flow and security guards; full portal/turma simulator pending |
| Keyring | Not ported |
| Hosted mode | Explicit startup rejection; no hosted support |
| Local package | Alternate names installed under disposable prefix only |
