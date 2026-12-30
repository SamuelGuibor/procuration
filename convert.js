// DOCX → PDF com o LibreOffice, uma conversão por vez.
//
// 30/12/2026: substitui a lib libreoffice-convert, que derrubava o serviço até
// alguém reiniciar no painel do Railway:
//   - ela não tinha prazo: um soffice travado segurava a fila para sempre;
//   - se criar a pasta temporária falhasse (/tmp cheio), a promise da fila
//     ficava rejeitada e TODO pedido seguinte esperava sem resposta;
//   - erro ao apagar a pasta temporária virava unhandledRejection e matava o Node.
// Aqui toda conversão tem prazo, o grupo de processos é morto, a pasta é
// apagada e a fila segue, dê certo ou errado.

const fs = require("fs");
const os = require("os");
const path = require("path");
const url = require("url");
const { spawn } = require("child_process");

const TMP_PREFIX = "docxconv-";
// Restos da lib antiga também são limpos.
const OLD_PREFIXES = [TMP_PREFIX, "libreofficeConvert_", "soffice"];
const MAX_QUEUE = 20;
const STDERR_LIMIT = 4000;

const SOFFICE_PATHS = [
  process.env.LIBRE_OFFICE_EXE,
  "/usr/bin/soffice",
  "/usr/bin/libreoffice",
  "C:/Program Files/LibreOffice/program/soffice.exe",
].filter(Boolean);

class ConvertError extends Error {
  /** code: busy | timeout | bad_document | cancelled | failed */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Lido a cada conversão. */
function timeoutMs() {
  return Number(process.env.CONVERT_TIMEOUT_MS) || 60_000;
}

function findSoffice() {
  const found = SOFFICE_PATHS.find((p) => fs.existsSync(p));
  if (!found) throw new ConvertError("failed", "LibreOffice (soffice) não encontrado");
  return found;
}

/** Mata o soffice e os filhos dele (soffice.bin/oosplash). */
function killTree(child) {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* já morreu */ }
}

async function removeDir(dir) {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (err) {
    console.warn(`[CONVERT] Não deu para apagar ${dir}: ${err.message}`);
  }
}

/** Apaga temporários de conversões anteriores. Só rodar sem conversão em andamento. */
async function cleanTemp() {
  const base = os.tmpdir();
  const names = await fs.promises.readdir(base).catch(() => []);
  const old = names.filter((n) => OLD_PREFIXES.some((p) => n.startsWith(p)));
  await Promise.all(old.map((n) => removeDir(path.join(base, n))));
  return old.length;
}

function runSoffice(bin, args) {
  return new Promise((resolve, reject) => {
    // detached = grupo próprio, para o kill alcançar os filhos (Linux).
    const child = spawn(bin, args, { detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-STDERR_LIMIT); });
    const limit = timeoutMs();
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, limit);
    child.once("error", (err) => { clearTimeout(timer); reject(new ConvertError("failed", err.message)); });
    // "exit" e não "close": um filho órfão com o stderr aberto seguraria o "close".
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (process.platform !== "win32") killTree(child);
      // Um tique para o stderr que já chegou ser lido antes de decidir o erro.
      setImmediate(() => {
        child.stderr.destroy();
        if (timedOut) reject(new ConvertError("timeout", `LibreOffice não terminou em ${limit / 1000}s`));
        else resolve({ code, stderr });
      });
    });
  });
}

async function convertOne(docx) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), TMP_PREFIX));
  try {
    const source = path.join(dir, "source.docx");
    await fs.promises.writeFile(source, docx);
    const { code, stderr } = await runSoffice(findSoffice(), [
      `-env:UserInstallation=${url.pathToFileURL(path.join(dir, "profile")).href}`,
      "--headless", "--convert-to", "pdf", "--outdir", dir, source,
    ]);
    // Quem decide é o PDF existir: o soffice escreve aviso no stderr mesmo quando converte.
    const pdf = await fs.promises.readFile(path.join(dir, "source.pdf")).catch(() => null);
    if (pdf && pdf.length) return pdf;
    if (/source file could not be loaded/i.test(stderr)) {
      throw new ConvertError("bad_document", "source file could not be loaded");
    }
    throw new ConvertError("failed", `soffice saiu com código ${code} sem gerar PDF: ${stderr.trim() || "sem detalhe"}`);
  } finally {
    await removeDir(dir);
  }
}

const stats = { waiting: 0, running: false, ok: 0, failed: 0, failuresInARow: 0, lastOkAt: null, lastError: null, lastErrorAt: null };
let tail = Promise.resolve();

/** Entra na fila. `isCancelled`: quem pediu já desistiu → não gasta conversão à toa. */
function convertDocx(docx, isCancelled = () => false) {
  if (stats.waiting >= MAX_QUEUE) {
    return Promise.reject(new ConvertError("busy", "Muitas conversões na fila"));
  }
  stats.waiting++;
  const job = tail.then(async () => {
    stats.waiting--;
    if (isCancelled()) throw new ConvertError("cancelled", "Pedido cancelado antes de converter");
    stats.running = true;
    try {
      const pdf = await convertOne(docx);
      stats.ok++;
      stats.failuresInARow = 0;
      stats.lastOkAt = new Date().toISOString();
      return pdf;
    } catch (err) {
      stats.failed++;
      // Documento corrompido é problema do arquivo, não do serviço.
      if (err.code !== "bad_document") stats.failuresInARow++;
      stats.lastError = String(err.message).slice(0, 300);
      stats.lastErrorAt = new Date().toISOString();
      throw err;
    } finally {
      stats.running = false;
    }
  });
  // A fila NUNCA fica rejeitada: uma falha não pode travar as próximas.
  tail = job.catch(() => {});
  return job;
}

module.exports = { convertDocx, cleanTemp, stats, ConvertError };
