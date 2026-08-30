/**
 * Loads .env from the server/ directory (one level up from dist/).
 * Hand-rolled since dotenv isn't available in this build sandbox.
 */

import * as fs from "fs";
import * as path from "path";

const envPath = path.resolve(__dirname, "..", ".env");
if (fs.existsSync(envPath)) {
  const contents = fs.readFileSync(envPath, "utf-8");
  for (const rawLine of contents.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
