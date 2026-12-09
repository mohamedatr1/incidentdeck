import { z } from 'zod';
import { INCIDENT_STATUSES, ROLES, SEVERITIES } from '../types';
import { AppError, fromZodError } from '../errors';

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const isoDateTime = z
  .string()
  .max(40)
  .refine((value) => ISO_DATETIME.test(value) && Number.isFinite(Date.parse(value)), {
    message: 'Must be an ISO-8601 timestamp with timezone',
  });

const serviceName = z
  .string()
  .min(1, 'Service name is required')
  .max(80)
  .regex(/^[a-z0-9][a-z0-9._-]{0,79}$/, 'Use lowercase letters, numbers, dot, underscore or dash');

const eventType = z
  .string()
  .min(1, 'Event type is required')
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/, 'Use letters, numbers, dot, underscore, colon or dash');

const environmentName = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'Invalid environment name');

const metadataSchema = z
  .record(z.string().min(1).max(100), z.unknown())
  .refine((value) => Object.keys(value).length <= 50, 'Metadata supports at most 50 keys')
  .refine((value) => {
    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8') <= 8192;
    } catch {
      return false;
    }
  }, 'Metadata must be at most 8 KiB of JSON');

export const eventIngestSchema = z
  .object({
    service: serviceName,
    eventType,
    severity: z.enum(SEVERITIES),
    message: z.string().trim().min(1, 'Message is required').max(4000),
    occurredAt: isoDateTime.optional(),
    environment: environmentName.default('production'),
    metadata: metadataSchema.optional(),
    idempotencyKey: z
      .string()
      .min(8, 'Idempotency key must be at least 8 characters')
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/, 'Idempotency key contains unsupported characters'),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address')),
    password: z.string().min(1, 'Password is required').max(200),
  })
  .strict();

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: z.string().min(12, 'New password must be at least 12 characters').max(200),
  })
  .strict();

export const createUserSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid email address')),
    name: z.string().trim().min(2).max(100),
    role: z.enum(ROLES),
    password: z.string().min(12, 'Password must be at least 12 characters').max(200),
  })
  .strict();

const globPattern = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._*-]+$/, 'Pattern supports letters, numbers, dot, underscore, dash and *');

const sortedUnique = (values: string[]) => new Set(values).size === values.length;

export const ruleCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(2000).optional().nullable(),
    servicePattern: globPattern,
    severities: z
      .array(z.enum(SEVERITIES))
      .min(1)
      .max(4)
      .refine(sortedUnique, 'Severities must be unique'),
    eventTypes: z.array(eventType).max(20).refine(sortedUnique, 'Event types must be unique').optional().nullable(),
    environments: z
      .array(environmentName)
      .max(10)
      .refine(sortedUnique, 'Environments must be unique')
      .optional()
      .nullable(),
    threshold: z.coerce.number().int().min(1).max(100_000),
    windowSeconds: z.coerce.number().int().min(1).max(86_400),
    cooldownSeconds: z.coerce.number().int().min(0).max(604_800),
    reopenWindowSeconds: z.coerce.number().int().min(0).max(604_800).optional().nullable(),
    priority: z.coerce.number().int().min(-100).max(100).default(0),
    incidentSeverity: z.enum(SEVERITIES),
    enabled: z.boolean().default(true),
  })
  .strict();

export const ruleUpdateSchema = ruleCreateSchema
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');

export const incidentListQuerySchema = z
  .object({
    status: z.enum(INCIDENT_STATUSES).optional(),
    severity: z.enum(SEVERITIES).optional(),
    service: z.string().max(80).optional(),
    assignedTo: z.string().max(100).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const eventListQuerySchema = z
  .object({
    service: z.string().max(80).optional(),
    severity: z.enum(SEVERITIES).optional(),
    eventType: z.string().max(80).optional(),
    environment: z.string().max(40).optional(),
    q: z.string().trim().max(200).optional(),
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const ruleListQuerySchema = z
  .object({
    enabled: z.enum(['true', 'false']).optional(),
    includeDeleted: z.enum(['true', 'false']).optional(),
    deletedOnly: z.enum(['true', 'false']).optional(),
    q: z.string().trim().max(200).optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const auditListQuerySchema = z
  .object({
    action: z.string().trim().max(100).optional(),
    actor: z.string().trim().max(200).optional(),
    q: z.string().trim().max(200).optional(),
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const pageQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(100_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export const incidentUpdateSchema = z
  .object({
    version: z.coerce.number().int().min(1),
    title: z.string().trim().min(3).max(200).optional(),
    description: z.string().trim().min(1).max(4000).optional(),
    severity: z.enum(SEVERITIES).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.title !== undefined || value.description !== undefined || value.severity !== undefined,
    'At least one editable field is required',
  );

export const versionedActionSchema = z
  .object({
    version: z.coerce.number().int().min(1),
  })
  .strict();

export const resolveIncidentSchema = z
  .object({
    version: z.coerce.number().int().min(1),
    resolutionSummary: z
      .string()
      .trim()
      .min(5, 'Resolution summary must be at least 5 characters')
      .max(4000),
  })
  .strict();

export const reopenIncidentSchema = z
  .object({
    version: z.coerce.number().int().min(1),
    reason: z.string().trim().min(3, 'A reopen reason is required').max(1000),
  })
  .strict();

export const assignIncidentSchema = z
  .object({
    version: z.coerce.number().int().min(1),
    userId: z.string().min(1).max(64).nullable(),
  })
  .strict();

export const noteSchema = z
  .object({
    body: z.string().trim().min(1, 'Note cannot be empty').max(5000),
    version: z.coerce.number().int().min(1).optional(),
  })
  .strict();

export const onCallRotationSchema = z.object({
  userIds: z.array(z.string().max(64)).min(1).max(10),
  periodMinutes: z.coerce.number().int().min(1).max(10080),
});

export const createServiceSchema = z
  .object({
    name: serviceName,
    displayName: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(2000).optional().nullable(),
    ownerTeam: z.string().trim().max(80).optional().nullable(),
    onCallUserId: z.string().max(64).optional().nullable(),
    onCallRotation: onCallRotationSchema.optional().nullable(),
  })
  .strict();

export const mfaConfirmSchema = z
  .object({
    code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  })
  .strict();

export const mfaLoginSchema = z
  .object({
    challengeToken: z.string().min(20).max(200),
    code: z
      .string()
      .trim()
      .regex(/^(\d{6}|[A-Za-z0-9]{5}-[A-Za-z0-9]{5})$/, 'Enter the 6-digit code or a backup code'),
  })
  .strict();

export const mfaDisableSchema = z
  .object({
    password: z.string().min(1).max(200),
  })
  .strict();

export const updateServiceSchema = z
  .object({
    displayName: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(2000).optional().nullable(),
    ownerTeam: z.string().trim().max(80).optional().nullable(),
    onCallUserId: z.string().max(64).optional().nullable(),
    onCallRotation: onCallRotationSchema.optional().nullable(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');

export const settingsUpdateSchema = z
  .object({
    reopenWindowSeconds: z.coerce.number().int().min(0).max(604_800).optional(),
    organizationName: z.string().trim().min(1).max(80).optional(),
    maxReopens: z.coerce.number().int().min(0).max(100).optional(),
    suppressionWindowSeconds: z.coerce.number().int().min(0).max(604_800).optional(),
    pagingProvider: z.enum(['webhook', 'pagerduty', 'slack', 'opsgenie']).optional(),
    webhookUrl: z
      .string()
      .trim()
      .max(500)
      .refine((value) => value === '' || /^https?:\/\//.test(value), 'Webhook URL must be empty or start with http(s)://')
      .optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'At least one field is required');

export const apiKeyCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    servicePattern: globPattern.optional().nullable(),
    environment: environmentName.optional().nullable(),
    rateLimitPerMinute: z.coerce.number().int().min(1).max(100_000).optional().nullable(),
  })
  .strict();

export const userStatusSchema = z
  .object({
    disabled: z.boolean(),
  })
  .strict();

export const adminPasswordResetSchema = z
  .object({
    newPassword: z.string().min(12, 'New password must be at least 12 characters').max(200),
  })
  .strict();

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw fromZodError(result.error);
  return result.data;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  nextCursor?: string | null;
}

export interface CursorPosition {
  key: string;
  id: string;
}

export function encodeCursor(key: string, id: string): string {
  return Buffer.from(JSON.stringify({ k: key, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): CursorPosition | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { k?: unknown; i?: unknown };
    if (typeof parsed.k !== 'string' || typeof parsed.i !== 'string') throw new Error('shape');
    return { key: parsed.k, id: parsed.i };
  } catch {
    throw new AppError(400, 'validation_error', 'Invalid pagination cursor');
  }
}

export function pageResult<T>(items: T[], total: number, page: number, pageSize: number): Page<T> {
  return {
    items,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}
