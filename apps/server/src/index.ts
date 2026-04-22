import { localUrl } from "./config.js";
import { startServer } from "./app.js";

const services = await startServer();
console.log(`Designer 3D Local rodando em ${localUrl}`);

void services;
