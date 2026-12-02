import express, { type Express } from "express";
import { existsSync } from "node:fs";
import path from "node:path";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.disable("x-powered-by");
app.use(helmet());
app.use(cookieParser());
app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: true }));
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 500,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);

app.use("/api", router);
const publicDir = path.resolve(process.cwd(), "public");
const publicIndex = path.join(publicDir, "index.html");
if (existsSync(publicIndex)) {
  app.use(express.static(publicDir, { index: false, maxAge: "1h" }));
  app.use((request, response, next) => {
    if (request.method !== "GET" || request.path.startsWith("/api/") || request.path === "/ws") {
      next();
      return;
    }
    response.sendFile(publicIndex, (error) => {
      if (error) next(error);
    });
  });
}
app.use((_request, response) => {
  response.status(404).json({ error: "Route not found." });
});
app.use(
  (
    error: unknown,
    _request: express.Request,
    response: express.Response,
    _next: express.NextFunction,
  ) => {
    if (error instanceof SyntaxError) {
      response.status(400).json({ error: "Request body contains invalid JSON." });
      return;
    }
    logger.error({ errorType: error instanceof Error ? error.name : "unknown" }, "Request failed");
    response.status(500).json({ error: "The request could not be completed." });
  },
);

export default app;
