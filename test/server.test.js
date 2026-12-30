// Sobe o servidor de verdade com uma chave fictícia. Rodar: npm test
const { test, after } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PORT = 3977;
const BASE = `http://localhost:${PORT}`;
const KEY = "chave-ficticia-de-teste";

const server = spawn(process.execPath, ["index.js"], {
  cwd: path.join(__dirname, ".."),
  env: { ...process.env, PORT: String(PORT), CONVERTER_API_KEY: KEY, ANTHROPIC_API_KEY: "ficticia" },
  stdio: "ignore",
});
const exited = new Promise((resolve) => server.once("exit", resolve));
after(() => server.kill());

async function waitUp() {
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${BASE}/health`).catch(() => null);
    if (res) return res.json();
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("o servidor não subiu");
}

const restart = (headers = {}) => fetch(`${BASE}/admin/restart`, { method: "POST", headers });

test("reinício só com a chave certa; encerra o processo para o laço subir outro", async () => {
  const health = await waitUp();
  assert.equal(health.status, "ok");
  assert.ok(health.startedAt);

  assert.equal((await restart()).status, 401);
  assert.equal((await restart({ "x-api-key": "errada" })).status, 401);
  assert.equal((await fetch(`${BASE}/health`)).status, 200);

  const res = await restart({ "x-api-key": KEY });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).startedAt, health.startedAt);
  assert.equal(await exited, 1);
});
