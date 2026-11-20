import { cpSync, mkdirSync } from "node:fs";

mkdirSync(".generated", { recursive: true });
cpSync("vendor/novnc", ".generated/novnc", { recursive: true, force: true });
