import { z } from "zod";
import { ManifestError, type ManifestIssue } from "./errors.js";
import { FORBIDDEN_OBJECT_KEYS, isValidJsonPointer } from "./json-pointer.js";
import { type TemplateRoot, validateTemplate } from "./template.js";

export const MANIFEST_SCHEMA_VERSION = "v1" as const;
export const MANIFEST_JSON_SCHEMA_ID = "https://dryrail.com/schemas/x-dryrail.v1.json" as const;

const JsonValueSchema = z.json();
const TemplateRecordSchema = z.record(z.string(), JsonValueSchema).superRefine((record, ctx) => {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Forbidden prototype key "${key}" is not allowed.`,
      });
    }
  }
});

export const JsonPointerSchema = z.string().refine(isValidJsonPointer, {
  message: "Must be a valid RFC 6901 JSON Pointer without forbidden prototype segments.",
});

export const EntityTypeSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, {
  message:
    "entityType must start with a lowercase ASCII letter and contain only [a-z0-9_-] (max 64 chars).",
});

export const ToolEffectSchema = z.enum([
  "read",
  "write_compensatable",
  "write_irreversible",
  "branch_native",
]);
export type ToolEffect = z.infer<typeof ToolEffectSchema>;

export const ManifestReviewStatusSchema = z.enum(["auto_safe", "needs_human_review", "approved"]);
export type ManifestReviewStatus = z.infer<typeof ManifestReviewStatusSchema>;

export const WriteOperationSchema = z.enum(["insert", "update", "delete", "action"]);
export type WriteOperation = z.infer<typeof WriteOperationSchema>;

export const PreFlightAssertionSchema = z
  .strictObject({
    pointer: JsonPointerSchema,
    equals: JsonValueSchema.optional(),
    in: z.array(JsonValueSchema).min(1).optional(),
    gte: z.number().finite().optional(),
    lte: z.number().finite().optional(),
    exists: z.boolean().optional(),
  })
  .superRefine((assertion, ctx) => {
    const hasOperator =
      assertion.equals !== undefined ||
      assertion.in !== undefined ||
      assertion.gte !== undefined ||
      assertion.lte !== undefined ||
      assertion.exists !== undefined;

    if (!hasOperator) {
      ctx.addIssue({
        code: "custom",
        message:
          "Pre-flight assertion must specify at least one operator: equals, in, gte, lte, or exists.",
      });
    }

    if (
      assertion.gte !== undefined &&
      assertion.lte !== undefined &&
      assertion.gte > assertion.lte
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["gte"],
        message: "Assertion lower bound 'gte' cannot be greater than upper bound 'lte'.",
      });
    }
  });
export type PreFlightAssertion = z.infer<typeof PreFlightAssertionSchema>;

export const PreFlightReadSchema = z.strictObject({
  tool: z.string().min(1),
  args: TemplateRecordSchema,
  assert: z.array(PreFlightAssertionSchema).min(1),
  capturePrevious: z.boolean().optional(),
});
export type PreFlightRead = z.infer<typeof PreFlightReadSchema>;

export const CompensateWithSchema = z.strictObject({
  tool: z.string().min(1),
  args: TemplateRecordSchema,
});
export type CompensateWith = z.infer<typeof CompensateWithSchema>;

export const ProjectionSchema = z.strictObject({
  template: TemplateRecordSchema,
});
export type ProjectionSpec = z.infer<typeof ProjectionSchema>;

export const MonetarySchema = z.strictObject({
  amountPointer: JsonPointerSchema,
  currencyPointer: JsonPointerSchema.optional(),
  defaultCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/, { message: "defaultCurrency must be a 3-letter ISO-4217 code." })
    .optional(),
  source: z.enum(["args", "result", "projection"]).default("args"),
  unitScale: z.number().positive().finite().default(1),
});
export type MonetarySpec = z.infer<typeof MonetarySchema>;

export const IdempotencySchema = z.discriminatedUnion("strategy", [
  z.strictObject({
    strategy: z.literal("header"),
    name: z.string().min(1),
  }),
  z.strictObject({
    strategy: z.literal("arg"),
    pointer: JsonPointerSchema,
  }),
  z.strictObject({
    strategy: z.literal("dedupe_read"),
    tool: z.string().min(1),
    args: TemplateRecordSchema,
    matchPointer: JsonPointerSchema.optional(),
  }),
  z.strictObject({
    strategy: z.literal("none"),
  }),
]);
export type IdempotencySpec = z.infer<typeof IdempotencySchema>;

export const ListSemanticsSchema = z.strictObject({
  entityType: EntityTypeSchema,
  itemsPointer: JsonPointerSchema,
  idPointer: JsonPointerSchema.default("/id"),
  filterArgs: z.record(z.string(), JsonPointerSchema).optional(),
});
export type ListSemantics = z.infer<typeof ListSemanticsSchema>;

export const ReadSemanticsSchema = z.strictObject({
  entityType: EntityTypeSchema,
  targetArgPointer: JsonPointerSchema,
  itemPointer: JsonPointerSchema.optional(),
});
export type ReadSemantics = z.infer<typeof ReadSemanticsSchema>;

export const BranchNativeSchema = z.strictObject({
  backend: z.enum(["sqlite", "neon"]),
  readonly: z.boolean().default(false),
});
export type BranchNativeSpec = z.infer<typeof BranchNativeSchema>;

const PROJECTION_ROOTS: ReadonlySet<TemplateRoot> = new Set(["args", "$symbolicId", "previous"]);
const PREFLIGHT_ROOTS: ReadonlySet<TemplateRoot> = new Set(["args", "$symbolicId"]);
const COMPENSATE_ROOTS: ReadonlySet<TemplateRoot> = new Set([
  "args",
  "result",
  "previous",
  "$symbolicId",
]);

function addTemplateIssues(
  ctx: z.RefinementCtx,
  template: unknown,
  allowedRoots: ReadonlySet<TemplateRoot>,
  prefixPath: readonly string[],
): void {
  const issues = validateTemplate(template, allowedRoots);
  for (const issue of issues) {
    const subSegments = issue.path.split("/").filter((s) => s.length > 0);
    ctx.addIssue({
      code: "custom",
      path: [...prefixPath, ...subSegments],
      message: issue.message,
    });
  }
}

export const BranchWireManifestV1Schema = z
  .strictObject({
    version: z.literal(MANIFEST_SCHEMA_VERSION).default(MANIFEST_SCHEMA_VERSION),
    effect: ToolEffectSchema,
    operation: WriteOperationSchema.optional(),
    entityType: EntityTypeSchema.optional(),
    idPointer: JsonPointerSchema.optional(),
    targetArgPointer: JsonPointerSchema.optional(),
    projection: ProjectionSchema.optional(),
    preFlightRead: PreFlightReadSchema.optional(),
    compensateWith: CompensateWithSchema.optional(),
    mergeable: z.boolean().default(false),
    monetary: MonetarySchema.optional(),
    idempotency: IdempotencySchema.optional(),
    listSemantics: ListSemanticsSchema.optional(),
    readSemantics: ReadSemanticsSchema.optional(),
    branchNative: BranchNativeSchema.optional(),
    reviewStatus: ManifestReviewStatusSchema.optional(),
    description: z.string().max(512).optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.effect === "write_compensatable" && manifest.compensateWith === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["compensateWith"],
        message: 'Manifest with effect "write_compensatable" must declare "compensateWith".',
      });
    }

    if (manifest.effect === "write_irreversible" && manifest.compensateWith !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["compensateWith"],
        message: 'Manifest with effect "write_irreversible" cannot declare "compensateWith".',
      });
    }

    if (manifest.effect === "read") {
      if (manifest.compensateWith !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["compensateWith"],
          message: 'Read tools cannot declare "compensateWith".',
        });
      }
      if (manifest.preFlightRead !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["preFlightRead"],
          message: 'Read tools cannot declare "preFlightRead".',
        });
      }
      if (manifest.operation !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["operation"],
          message: 'Read tools cannot declare write "operation".',
        });
      }
      if (manifest.projection !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["projection"],
          message: 'Read tools cannot declare "projection".',
        });
      }
      if (manifest.monetary !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["monetary"],
          message: 'Read tools cannot declare "monetary".',
        });
      }
      if (manifest.idempotency !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["idempotency"],
          message: 'Read tools cannot declare "idempotency".',
        });
      }
    } else {
      if (manifest.listSemantics !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["listSemantics"],
          message: 'Only tools with effect "read" may declare "listSemantics".',
        });
      }
      if (manifest.readSemantics !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["readSemantics"],
          message: 'Only tools with effect "read" may declare "readSemantics".',
        });
      }
    }

    if (manifest.effect === "branch_native" && manifest.branchNative === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["branchNative"],
        message: 'Manifest with effect "branch_native" must declare "branchNative" configuration.',
      });
    }

    if (manifest.effect !== "branch_native" && manifest.branchNative !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["branchNative"],
        message: 'Only tools with effect "branch_native" may declare "branchNative".',
      });
    }

    if (manifest.operation === "insert") {
      if (manifest.entityType === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["entityType"],
          message: 'Write operation "insert" must declare "entityType".',
        });
      }
      if (manifest.idPointer === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["idPointer"],
          message: 'Write operation "insert" must declare "idPointer".',
        });
      }
    }

    if (manifest.operation === "update" || manifest.operation === "delete") {
      if (manifest.entityType === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["entityType"],
          message: `Write operation "${manifest.operation}" must declare "entityType".`,
        });
      }
      if (manifest.targetArgPointer === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["targetArgPointer"],
          message: `Write operation "${manifest.operation}" must declare "targetArgPointer".`,
        });
      }
    }

    if (manifest.idPointer !== undefined && manifest.entityType === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["entityType"],
        message: '"entityType" is required whenever "idPointer" is declared.',
      });
    }

    if (manifest.projection !== undefined) {
      addTemplateIssues(ctx, manifest.projection.template, PROJECTION_ROOTS, [
        "projection",
        "template",
      ]);
    }

    if (manifest.preFlightRead !== undefined) {
      addTemplateIssues(ctx, manifest.preFlightRead.args, PREFLIGHT_ROOTS, [
        "preFlightRead",
        "args",
      ]);
    }

    if (manifest.compensateWith !== undefined) {
      addTemplateIssues(ctx, manifest.compensateWith.args, COMPENSATE_ROOTS, [
        "compensateWith",
        "args",
      ]);
    }

    if (manifest.idempotency?.strategy === "dedupe_read") {
      addTemplateIssues(ctx, manifest.idempotency.args, PREFLIGHT_ROOTS, ["idempotency", "args"]);
    }
  });

export type BranchWireManifestV1 = z.infer<typeof BranchWireManifestV1Schema>;
export type BranchWireManifestV1Input = z.input<typeof BranchWireManifestV1Schema>;

export const McpToolAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .passthrough();
export type McpToolAnnotations = z.infer<typeof McpToolAnnotationsSchema>;

export const McpToolDefinitionSchema = z
  .object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    annotations: McpToolAnnotationsSchema.optional(),
    "x-dryrail": BranchWireManifestV1Schema.optional(),
    "x-branchwire": BranchWireManifestV1Schema.optional(),
  })
  .passthrough();
export type McpToolDefinition = z.infer<typeof McpToolDefinitionSchema>;
export type McpToolDefinitionInput = z.input<typeof McpToolDefinitionSchema>;

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): readonly ManifestIssue[] {
  return issues.map((issue) => ({
    path: issue.path.length > 0 ? `/${issue.path.join("/")}` : "/",
    message: issue.message,
  }));
}

/**
 * Parses and validates an `x-dryrail` v1 manifest object, throwing a typed `ManifestError` on failure.
 */
export function parseManifest(input: unknown): BranchWireManifestV1 {
  const parsed = BranchWireManifestV1Schema.safeParse(input);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error.issues);
    const summary = issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    throw new ManifestError(
      "BW_MANIFEST_INVALID",
      `Invalid x-dryrail manifest: ${summary}`,
      issues,
    );
  }
  return parsed.data;
}

/**
 * Generates the canonical JSON Schema (Draft 2020-12) for `x-dryrail` v1 from the Zod schema.
 */
export function exportManifestJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(BranchWireManifestV1Schema, {
    unrepresentable: "any",
  }) as Record<string, unknown>;

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: MANIFEST_JSON_SCHEMA_ID,
    title: "DryRail Tool Manifest v1",
    description:
      "Declarative x-dryrail v1 contract attached to MCP tool definitions for dry-run isolation, pre-flight validation, and Saga compensation.",
    ...generated,
  };
}
