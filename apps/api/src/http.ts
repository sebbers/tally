import type { FastifyReply } from "fastify";
import { z, type ZodTypeAny } from "zod";

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const notFound = (what = "Not found") => new HttpError(404, "not_found", what);
export const conflict = (message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(409, "conflict", message, extra);

/** Validate input with zod; a failure is a 400 that names the bad fields. */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const fields = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
    throw new HttpError(400, "invalid_request", fields.join("; "), { fields });
  }
  return result.data;
}

export function sendError(reply: FastifyReply, err: HttpError): FastifyReply {
  return reply.code(err.statusCode).send({ error: err.code, message: err.message, ...err.extra });
}

export const uuid = z.string().uuid();
