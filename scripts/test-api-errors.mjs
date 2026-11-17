import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(path.join(tmpdir(), "inky-api-errors-"));
try {
  execFileSync(path.join(root, "frontend/node_modules/.bin/tsc"), [
    path.join(root, "frontend/src/apiErrors.ts"),
    "--target",
    "ES2022",
    "--module",
    "ES2022",
    "--skipLibCheck",
    "--outDir",
    temporary
  ]);
  writeFileSync(path.join(temporary, "package.json"), '{"type":"module"}');
  const { apiErrorMessage } = await import(pathToFileURL(path.join(temporary, "apiErrors.js")));
  const html = "<!DOCTYPE html><html><title>502: Bad gateway</title></html>";
  for (const contentType of ["text/html", "text/plain", "application/json"]) {
    const message = await apiErrorMessage(
      new Response(html, {
        status: 502,
        headers: { "content-type": contentType }
      })
    );
    assert.equal(message, "Inky is temporarily unavailable (HTTP 502). Please try again in a moment.");
  }
  for (const detail of ["Unable to load the RC language template.", "No public release candidate is available."]) {
    assert.equal(await apiErrorMessage(Response.json({ detail }, { status: 502 })), detail);
  }
  assert.equal(await apiErrorMessage(new Response("Download too large", { status: 400 })), "Download too large");
  for (const response of [
    new Response(null, { status: 503 }),
    new Response("{broken", { status: 503, headers: { "content-type": "application/json" } }),
    Response.json({ detail: html }, { status: 503 }),
    Response.json({ detail: [{ msg: "Invalid input" }] }, { status: 503 })
  ]) {
    assert.equal(
      await apiErrorMessage(response),
      "Inky is temporarily unavailable (HTTP 503). Please try again in a moment."
    );
  }
  assert.match(await apiErrorMessage(new Response(html, { status: 403 })), /HTTP 403/);
  console.log("API error checks passed");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
