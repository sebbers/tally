/**
 * Serves the built web app (apps/web/dist) from the API, so production is one service on one
 * origin. On only when WEB_DIST_DIR is set; development uses the Vite dev server instead.
 */
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

export async function registerWebApp(app: FastifyInstance, distDir: string): Promise<void> {
  const root = path.resolve(distDir);
  await app.register(fastifyStatic, {
    root,
    // The headers below are the only cache policy; the plugin's own would overwrite them.
    cacheControl: false,
    // Vite fingerprints everything under /assets, so those can be cached for good.
    setHeaders(res, filePath) {
      const immutable = filePath.startsWith(path.join(root, "assets") + path.sep);
      res.setHeader("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
    },
  });

  // Client-side routes (/transactions, /recon, ...) get index.html. Unknown /api paths stay JSON 404s.
  app.setNotFoundHandler((req, reply) => {
    const pathname = req.url.split("?")[0] ?? "";
    if (req.method === "GET" && !pathname.startsWith("/api/") && pathname !== "/api") {
      return reply.header("cache-control", "no-cache").sendFile("index.html");
    }
    return reply.code(404).send({ error: "not_found", message: "Not found." });
  });
}
