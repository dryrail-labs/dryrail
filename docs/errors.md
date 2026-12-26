# BranchWire Error Code Catalog (`BW_*`)

Stable domain error codes emitted by BranchWire packages.

## `@branchwire/manifest` (`ManifestError`)

| Code                            | Meaning                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `BW_MANIFEST_INVALID`           | Tool `x-branchwire` manifest failed Zod v1 schema validation or cross-field rules.           |
| `BW_MANIFEST_SERVER_VALIDATION` | Server-level cross-reference validation failed (e.g., missing `compensateWith.tool`).        |
| `BW_JSON_POINTER_INVALID`       | Invalid RFC 6901 JSON Pointer syntax or forbidden prototype-chain segment.                   |
| `BW_TEMPLATE_SYNTAX_ERROR`      | Invalid `{{ ... }}` template expression syntax.                                              |
| `BW_TEMPLATE_SECURITY_ERROR`    | Forbidden prototype-chain key (`__proto__`, `constructor`, `prototype`) in template path.    |
| `BW_TEMPLATE_MISSING_VALUE`     | Required template variable resolved to `undefined` under strict missing strategy.            |
| `BW_TEMPLATE_TYPE_ERROR`        | Mixed string template resolved to a non-primitive object/array.                              |
| `BW_TOOL_BLOCKED_SHADOW`        | Tool has no manifest and is not marked safe read-only; blocked fail-closed in `shadow` mode. |
| `BW_CONFIG_INVALID`             | `defineConfig()` input failed `BranchWireConfigSchema` validation.                           |

## `@branchwire/core` & Storage Drivers (`CoreError`)

| Code                              | Meaning                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `BW_BRANCH_NOT_FOUND`             | Referenced `branchId` does not exist in storage.                                                                                   |
| `BW_BRANCH_INVALID_TRANSITION`    | Disallowed `BranchStatus` state machine transition.                                                                                |
| `BW_BRANCH_EXPIRED`               | Branch TTL (`expiresAt`) has elapsed.                                                                                              |
| `BW_BRANCH_FORK_FORBIDDEN`        | Branch cannot be forked in its current status (only `open` and `sealed` are forkable).                                             |
| `BW_BRANCH_LOCKED`                | Branch is not `open` and cannot accept new mutations or snapshot reads.                                                            |
| `BW_INVALID_REF`                  | Symbolic reference `$ref` is malformed, not present in the branch's active overlay, or has been deleted.                           |
| `BW_TOOL_ARGS_INVALID`            | Tool arguments failed Ajv `inputSchema` validation, target pointer lookup, or prototype-key safety checks.                         |
| `BW_SCHEMA_VALIDATION_ERROR`      | Tool `inputSchema` failed Ajv compilation.                                                                                         |
| `BW_OVERLAY_CONFLICT`             | Attempted to update or delete an entity that is already marked deleted in the branch overlay.                                      |
| `BW_PREFLIGHT_FAILED`             | Declarative `preFlightRead` assertion or read check rejected a shadow write (recorded with `status: "rejected"`).                  |
| `BW_SHADOW_INVALID_OPERATION`     | Attempted to record a non-shadow-write tool or missing manifest configuration in `ShadowLedger`.                                   |
| `BW_CANONICALIZATION_ERROR`       | Value cannot be serialized under RFC 8785 JCS (non-finite number, cycle, lone surrogate, or unsupported type).                     |
| `BW_SNAPSHOT_INVALID_INPUT`       | Invalid `SnapshotReadCache` configuration limit or empty `branchId`/`server`/`tool` identifier.                                    |
| `BW_SNAPSHOT_SIZE_LIMIT_EXCEEDED` | Snapshot payload exceeded `maxResponseBytes`, `maxBranchBytes`, or `maxEntriesPerBranch`.                                          |
| `BW_ZDR_MEMORY_LIMIT_EXCEEDED`    | Ephemeral branch exceeded per-tenant or global DEK quota (`HTTP 413`).                                                             |
| `BW_ZDR_KEY_DESTROYED`            | Requested decryption of an ephemeral branch ciphertext whose per-branch DEK was shredded (`HTTP 410`) or failed GCM AAD/tag check. |
| `BW_ZDR_SIGNATURE_INVALID`        | Ed25519 ZDR receipt signing input is invalid or failed cryptographic signature verification (`HTTP 500`).                          |
| `BW_STORAGE_ERROR`                | Persistence driver error (e.g., closed driver, invalid TTL, or SQLite immutability trigger violation).                             |
| `BW_STORAGE_MIGRATION_ERROR`      | SQL migration discovery, ordering, checksum mismatch, or execution error.                                                          |

## `@branchwire/planner` (`PlannerError`)

| Code                           | HTTP | Meaning                                                                                             |
| ------------------------------ | ---- | --------------------------------------------------------------------------------------------------- |
| `BW_IRREVERSIBLE_NOT_TERMINAL` | 422  | A non-irreversible step depends on a `write_irreversible` step, violating Saga compensation safety. |
| `BW_PLAN_CYCLE`                | 422  | Cyclic dependency detected in compiled DAG (`details.cycle` contains exact step chain).             |
| `BW_PLAN_UNRESOLVED_REF`       | 422  | Recorded shadow write references a `$ref` that has no creator step in the branch ledger.            |
| `BW_PLAN_CONFLICT`             | 422  | Invalid planner configuration or inconsistent edge/node reference during DAG compilation.           |

## `@branchwire/policy` (`PolicyError`)

| Code                         | HTTP | Meaning                                                                                          |
| ---------------------------- | ---- | ------------------------------------------------------------------------------------------------ |
| `BW_POLICY_CONFIG_INVALID`   | 500  | Invalid policy rule, prompt template, signing secret, or Gemini Decision Model configuration.    |
| `BW_POLICY_INVALID_INPUT`    | 400  | Empty/duplicate `planIds` or invalid actor/plan evaluation input.                                |
| `BW_POLICY_PLAN_NOT_FOUND`   | 404  | Referenced `planId` does not exist in storage.                                                   |
| `BW_POLICY_VETOED`           | 422  | Plan(s) vetoed by deterministic hard policy rule(s) or all Best-of-N candidates rejected.        |
| `BW_POLICY_DECISION_LOCKED`  | 409  | Automated evaluation attempted on a plan already decided by a human reviewer.                    |
| `BW_POLICY_MODEL_ERROR`      | 502  | Decision Model returned invalid JSON, failed schema validation, or exhausted upstream retries.   |
| `BW_POLICY_ZDR_VIOLATION`    | 412  | Configured `DecisionModel` lacks `zdrCompliant: true` under ephemeral/ZDR policy.                |
| `BW_POLICY_REGION_VIOLATION` | 412  | Configured `DecisionModel` region is outside `allowedModelRegions` under ZDR policy.             |
| `BW_APPROVAL_NOT_FOUND`      | 404  | Plan has no active `approved` decision record.                                                   |
| `BW_APPROVAL_HASH_MISMATCH`  | 409  | Plan `hash` changed since approval or mismatched `expectedPlanHash`, invalidating authorization. |
| `BW_APPROVAL_TOKEN_INVALID`  | 422  | Approval token signature is invalid, malformed, or does not match the latest decision/`planId`.  |

## `@branchwire/saga` (`SagaError`)

| Code                     | HTTP | Meaning                                                                                                   |
| ------------------------ | ---- | --------------------------------------------------------------------------------------------------------- |
| `BW_SAGA_CONFIG_INVALID` | 500  | Invalid executor configuration (e.g., missing `branchNativeHandler` when executing `branch_native` step). |
| `BW_SAGA_INVALID_INPUT`  | 400  | Blank `branchId` passed to `commitBranch` or `getCommitStatus`.                                           |
| `BW_SAGA_NOT_FOUND`      | 404  | Missing compiled plan or missing `SagaRun` when querying commit status.                                   |
| `BW_SAGA_CONFLICT`       | 409  | Non-`sealed` branch, concurrent commit in flight, unique lock violation, or current policy rule veto.     |
| `BW_DRIFT_DETECTED`      | 409  | Live external `preFlightRead` assertion failed before commit lock acquisition (0 writes performed).       |

## `@branchwire/gateway` (`GatewayError`)

| Code                           | HTTP | Meaning                                                                                                                        |
| ------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| `BW_GATEWAY_UNAUTHORIZED`      | 401  | Missing or invalid gateway API key (`Authorization: Bearer` or `x-api-key`).                                                   |
| `BW_GATEWAY_FORBIDDEN`         | 403  | Missing required scope, disabled `passthrough` mode, or self-approval blocked by separation of duties.                         |
| `BW_GATEWAY_BAD_REQUEST`       | 400  | Malformed JSON-RPC, header/body mismatch (`Mcp-Method`/`Mcp-Name`), or invalid `x-branchwire-*` header.                        |
| `BW_BRANCH_HEADER_MISMATCH`    | 400  | Branch ID in `/b/:branchId/mcp` URL path disagrees with `x-branchwire-branch` request header.                                  |
| `BW_GATEWAY_PAYLOAD_TOO_LARGE` | 413  | Request body exceeded configured `maxBodyBytes` limit.                                                                         |
| `BW_GATEWAY_SERVER_NOT_FOUND`  | 404  | Referenced upstream server ID is not registered on the gateway.                                                                |
| `BW_GATEWAY_KEY_NOT_FOUND`     | 404  | Referenced API key ID does not exist for the authenticated tenant.                                                             |
| `BW_GATEWAY_WEBHOOK_NOT_FOUND` | 404  | Referenced webhook ID does not exist for the authenticated tenant.                                                             |
| `BW_GATEWAY_UPSTREAM_TIMEOUT`  | 504  | Upstream MCP server did not respond within `requestTimeoutMs`.                                                                 |
| `BW_GATEWAY_UPSTREAM_ERROR`    | 502  | Upstream MCP server returned a transport failure, invalid JSON, or 5xx error.                                                  |
| `BW_GATEWAY_CIRCUIT_OPEN`      | 503  | Per-server circuit breaker is open due to consecutive upstream failures.                                                       |
| `BW_GATEWAY_NOT_IMPLEMENTED`   | 501  | Direct `x-branchwire-mode: commit` on `/mcp` (use `POST /branches/:id/commit`) or unconfigured adapter.                        |
| `BW_GATEWAY_CONFIG_INVALID`    | 500  | Invalid gateway configuration (e.g., malformed `scrypt` key hash, missing/invalid encryption key, or invalid upstream URL/ID). |
| `BW_GATEWAY_CRYPTO_ERROR`      | 500  | Upstream credential envelope decryption, key version resolution, or AES-GCM AAD verification failed.                           |
| `BW_GATEWAY_NOT_READY`         | 503  | Gateway readiness probe (`/readyz`) failed because storage, encryption keyring, ZDR signer, or cluster bus is unavailable.     |
| `BW_RATE_LIMITED`              | 429  | Tenant or IP token-bucket rate limit exceeded (`Retry-After` header indicates backoff seconds).                                |
| `BW_TENANT_DUPLICATE`          | 409  | Tenant identifier conflict during control-plane provisioning.                                                                  |

## `@branchwire/adapter-sqlite-branch` (`SqliteBranchError`)

| Code                              | HTTP | Meaning                                                                                                   |
| --------------------------------- | ---- | --------------------------------------------------------------------------------------------------------- |
| `BW_SQLITE_INVALID_CONFIG`        | 500  | Invalid adapter paths (`:memory:` `mainDbPath`, missing DB file, or closed adapter).                      |
| `BW_SQLITE_INVALID_BRANCH_ID`     | 400  | `branchId` failed path-traversal or safe-identifier validation.                                           |
| `BW_SQLITE_SQL_FORBIDDEN`         | 403  | SQL violated `readonly` mode, `setAuthorizer` policy (`ATTACH`/`PRAGMA`/`load_extension`), or length cap. |
| `BW_SQLITE_EXECUTION_ERROR`       | 400  | SQLite query or statement execution failed on branch or main database.                                    |
| `BW_DRIFT_DETECTED`               | 409  | Primary SQLite database state hash drifted from the branch baseline prior to commit.                      |
| `BW_SQLITE_COMPENSATION_CONFLICT` | 409  | Primary SQLite database was modified externally after commit step, blocking automatic rollback.           |
| `BW_SQLITE_UNDO_LIMIT_EXCEEDED`   | 413  | Pre-commit SQLite undo snapshot exceeded configured `maxUndoBytes` limit.                                 |

## `@branchwire/adapter-neon-branch` (`NeonBranchError`)

| Code                     | HTTP | Meaning                                                                           |
| ------------------------ | ---- | --------------------------------------------------------------------------------- |
| `BW_NEON_DISABLED`       | 403  | Neon adapter is disabled fail-closed (`enabled !== true`).                        |
| `BW_NEON_INVALID_CONFIG` | 500  | Missing Neon credentials, non-HTTPS `apiBaseUrl`, or TTL outside `(0, maxTtlMs]`. |
| `BW_NEON_API_ERROR`      | 502  | Neon Console API request or SQL runner execution failed (credentials redacted).   |
| `BW_NEON_SQL_FORBIDDEN`  | 400  | Empty or invalid SQL payload submitted to Neon `branch_native` tool.              |
| `BW_NEON_BRANCH_EXPIRED` | 410  | Ephemeral Neon branch TTL elapsed prior to execution.                             |

## `@branchwire/adapter-hubspot` (`HubSpotAdapterError`)

| Code                              | HTTP | Meaning                                                                                   |
| --------------------------------- | ---- | ----------------------------------------------------------------------------------------- |
| `BW_HUBSPOT_INVALID_CONFIG`       | 500  | Missing HubSpot access token, invalid rate-limiter config, or non-HTTPS `apiBaseUrl`.     |
| `BW_HUBSPOT_INVALID_ARGS`         | 400  | Missing or invalid tool arguments passed to `HubSpotMcpServer`.                           |
| `BW_HUBSPOT_API_ERROR`            | 502  | HubSpot CRM v3 REST request failed (credentials redacted).                                |
| `BW_HUBSPOT_RATE_LIMITED`         | 429  | Per-account token bucket exhausted or upstream returned `429` with `Retry-After`.         |
| `BW_HUBSPOT_NOT_FOUND`            | 404  | Referenced HubSpot contact or deal was not found.                                         |
| `BW_HUBSPOT_PRODUCTION_FORBIDDEN` | 403  | Fail-closed guard blocked non-test HubSpot portal (`isDeveloperTestAccount` not enabled). |

## `@branchwire/adapter-magento` (`MagentoAdapterError`)

| Code                              | HTTP | Meaning                                                                               |
| --------------------------------- | ---- | ------------------------------------------------------------------------------------- |
| `BW_MAGENTO_INVALID_CONFIG`       | 500  | Missing Magento access token or non-HTTPS `baseUrl` on non-loopback host.             |
| `BW_MAGENTO_INVALID_ARGS`         | 400  | Missing or invalid tool arguments passed to `MagentoMcpServer`.                       |
| `BW_MAGENTO_API_ERROR`            | 502  | Magento 2 / MageOS REST v1 request failed (credentials redacted).                     |
| `BW_MAGENTO_NOT_FOUND`            | 404  | Referenced Magento cart or order was not found.                                       |
| `BW_MAGENTO_PRODUCTION_FORBIDDEN` | 403  | Fail-closed guard blocked non-local Magento store (`isLocalDevInstance` not enabled). |
| `BW_MAGENTO_ORDER_NOT_CANCELABLE` | 409  | Magento order could not be canceled (not in `pending`/`processing`/`holded` state).   |

## JSON-RPC Error Mapping (`POST /mcp` and `POST /mcp/:server`)

| JSON-RPC Code | Mapped `BW_*` Codes                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `-32001`      | `BW_BRANCH_NOT_FOUND`, `BW_GATEWAY_SERVER_NOT_FOUND`                                                                                                                     |
| `-32002`      | `BW_GATEWAY_UPSTREAM_TIMEOUT`, `BW_GATEWAY_UPSTREAM_ERROR`, `BW_GATEWAY_CIRCUIT_OPEN`, `BW_NEON_API_ERROR`                                                               |
| `-32003`      | `BW_TOOL_BLOCKED_SHADOW`, `BW_GATEWAY_FORBIDDEN`, `BW_SQLITE_SQL_FORBIDDEN`, `BW_NEON_DISABLED`, `BW_TENANT_REQUIRED`, `BW_TENANT_SUSPENDED`                             |
| `-32004`      | `BW_BRANCH_EXPIRED`, `BW_BRANCH_LOCKED`, `BW_OVERLAY_CONFLICT`, `BW_SHADOW_INVALID_OPERATION`, `BW_DRIFT_DETECTED`                                                       |
| `-32005`      | `BW_PREFLIGHT_FAILED`                                                                                                                                                    |
| `-32006`      | `BW_GATEWAY_PAYLOAD_TOO_LARGE`                                                                                                                                           |
| `-32602`      | `BW_TOOL_ARGS_INVALID`, `BW_INVALID_REF`, `BW_GATEWAY_BAD_REQUEST`, `BW_BRANCH_HEADER_MISMATCH`, `BW_SQLITE_INVALID_BRANCH_ID`, `BW_NEON_SQL_FORBIDDEN`, manifest errors |
| `-32603`      | Unhandled internal errors (sanitized generic message with `requestId`)                                                                                                   |

### F15-F17 Gateway, Multi-Tenant, SDK & Agent Harness Error Codes

| Code                          | HTTP | Meaning                                                                                               |
| ----------------------------- | ---- | ----------------------------------------------------------------------------------------------------- |
| `BW_TENANT_REQUIRED`          | 401  | Missing, blank, or malformed `tenantId` bound to authentication context (fail-closed)                 |
| `BW_TENANT_SUSPENDED`         | 403  | Authenticated tenant is suspended (`tenantSuspended: true`) and denied gateway operations             |
| `BW_TENANT_QUOTA_EXCEEDED`    | 429  | Tenant exceeded active branch, snapshot storage, or concurrency quota                                 |
| `BW_GATEWAY_SSRF_BLOCKED`     | 403  | Upstream URL or resolved DNS IP blocked by SSRF policy (metadata, private network, scheme, allowlist) |
| `BW_GATEWAY_SSE_LIMIT`        | 429  | Concurrent SSE connections to `/branches/:id/commit/events` reached `maxSseConnections`               |
| `BW_DEMO_MODE_DISABLED`       | 403  | `POST /demo/simulate-step3-failure` called while `demoMode` is `false` (fail-closed)                  |
| `BW_SDK_CONFIG_INVALID`       | 400  | Invalid `BranchWireClient` configuration (e.g. empty `baseUrl`)                                       |
| `BW_SDK_HTTP_ERROR`           | 4xx+ | Non-OK HTTP response from gateway without a structured `BW_*` payload                                 |
| `BW_SDK_NETWORK_ERROR`        | 0    | Transport or SSE stream failure                                                                       |
| `BW_SDK_PARSE_ERROR`          | 200  | Gateway returned malformed JSON                                                                       |
| `BW_AGENT_CONFIG_INVALID`     | -    | Invalid `GeminiRateLimiter` or `GeminiModelAdapter` configuration                                     |
| `BW_AGENT_BUDGET_EXCEEDED`    | -    | Agent exceeded `maxSteps` or `maxTokens` on a branch                                                  |
| `BW_AGENT_RATE_LIMITED`       | -    | Gemini/HTTP 429 rate limit persisted after `maxRetries`                                               |
| `BW_AGENT_SCENARIO_NOT_FOUND` | -    | Unknown scenario ID requested from `HARNESS_SCENARIOS`                                                |
