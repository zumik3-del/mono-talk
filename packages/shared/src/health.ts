import { Type, type Static } from "@sinclair/typebox";

/** Overall service status reported by the health endpoint. */
export const SERVICE_STATUSES = ["ok", "degraded"] as const;

export type ServiceStatus = (typeof SERVICE_STATUSES)[number];

export const ServiceStatusSchema = Type.Union(
  SERVICE_STATUSES.map((status) => Type.Literal(status)),
);

/** Body of `GET /healthz`. */
export const HealthResponseSchema = Type.Object(
  {
    status: ServiceStatusSchema,
    /** Application version taken from apps/api/package.json. */
    version: Type.String(),
    /** Process uptime in whole seconds. */
    uptime: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type HealthResponse = Static<typeof HealthResponseSchema>;
