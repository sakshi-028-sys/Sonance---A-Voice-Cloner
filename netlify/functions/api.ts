import serverless from "serverless-http";
import { createApiApp } from "../../server.ts";

const app = createApiApp();

export const handler = serverless(app);
