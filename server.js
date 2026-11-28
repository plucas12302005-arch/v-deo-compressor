'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const {
  BYTES_PER_MB,
  formatBytes,
  checkFfmpeg,
  probeVideo,
  calculateEncodingPlan,
  compressVideo,
  safeUnlink,
} = require('./src/compressor');

const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB local limit

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
const PASSLOGS_DIR = path.join(DATA_DIR, 'passlogs');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTPUTS_DIR, { recursive: true });
fs.mkdirSync(PASSLOGS_DIR, { recursive: true });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

const uploads = new Map(); // uploadId -> { id, originalName, filePath, meta, createdAt }
const jobs = new Map(); // jobId -> { id, uploadId, originalName, outputPath, downloadName, options, plan, status, progress, result, error, createdAt, abortController, sseClients }

let ffmpegStatus = { available: false, version: 'checking...' };

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Payload JSON excedeu o limite permitido.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (_) {
        reject(new Error('JSON inválido no corpo da requisição.'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'video.mp4'));
  return base.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'video.mp4';
}

function buildDownloadFilename(originalName, outputSizeBytes) {
  const clean = sanitizeFilename(originalName);
  const ext = path.extname(clean);
  const stem = ext ? clean.slice(0, -ext.length) : clean;
  const mbStr = (outputSizeBytes / BYTES_PER_MB).toFixed(1).replace('.', '-');
  return `${stem}_comprimido_${mbStr}MB.mp4`;
}

function serializeJob(job) {
  return {
    id: job.id,
    uploadId: job.uploadId,
    originalName: job.originalName,
    downloadName: job.downloadName,
    options: job.options,
    plan: job.plan,
    status: job.status,
    progress: job.progress,
    result: job.result,
    error: job.error,
    createdAt: job.createdAt,
  };
}

function broadcastJobEvent(job, eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const clientRes of job.sseClients) {
    try {
      clientRes.write(data);
    } catch (_) {
      job.sseClients.delete(clientRes);
    }
  }
}

function streamVideoWithRange(req, res, filePath, contentType = 'video/mp4') {
  if (!filePath || !fs.existsSync(filePath)) {
    return sendJson(res, 404, { error: 'Arquivo de vídeo não encontrado.' });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;

    if (start >= fileSize || start > end || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }

    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.end());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.end());
    stream.pipe(res);
  }
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch (_) {
    res.writeHead(400);
    return res.end('Bad Request');
  }

  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(fullPath);

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(fullPath).pipe(res);
}

async function handleUpload(req, res) {
  if (!ffmpegStatus.available) {
    return sendJson(res, 503, { error: 'FFmpeg não está disponível neste servidor.' });
  }

  const rawHeaderName = req.headers['x-file-name'];
  let originalName = 'video.mp4';
  if (rawHeaderName) {
    try {
      originalName = sanitizeFilename(decodeURIComponent(String(rawHeaderName)));
    } catch (_) {
      originalName = sanitizeFilename(String(rawHeaderName));
    }
  }

  const ext = path.extname(originalName).toLowerCase();
  const allowedExts = ['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.flv', '.wmv', '.ts'];
  const safeExt = allowedExts.includes(ext) ? ext : '.mp4';

  const uploadId = crypto.randomBytes(8).toString('hex');
  const filePath = path.join(UPLOADS_DIR, `${uploadId}${safeExt}`);
  const writeStream = fs.createWriteStream(filePath);

  let receivedBytes = 0;
  let aborted = false;
  let responded = false;

  const failUpload = (statusCode, message) => {
    if (responded) return;
    responded = true;
    aborted = true;
    writeStream.destroy();
    safeUnlink(filePath);
    sendJson(res, statusCode, { error: message });
  };

  req.on('data', (chunk) => {
    if (aborted) return;
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_UPLOAD_BYTES) {
      failUpload(413, 'Arquivo muito grande. O limite máximo permitido é 4 GB.');
      req.destroy();
      return;
    }
    if (!writeStream.write(chunk)) {
      req.pause();
    }
  });

  writeStream.on('drain', () => {
    if (!aborted) req.resume();
  });

  req.on('aborted', () => {
    aborted = true;
    writeStream.destroy();
    safeUnlink(filePath);
  });

  req.on('error', () => {
    failUpload(500, 'Erro durante o recebimento do arquivo.');
  });

  writeStream.on('error', () => {
    failUpload(500, 'Erro ao gravar o arquivo no disco.');
  });

  req.on('end', () => {
    if (aborted) return;
    writeStream.end();
  });

  writeStream.on('finish', async () => {
    if (aborted || responded) return;
    if (receivedBytes === 0) {
      return failUpload(400, 'O arquivo enviado está vazio.');
    }

    try {
      const meta = await probeVideo(filePath);
      const record = {
        id: uploadId,
        originalName,
        filePath,
        meta,
        createdAt: new Date().toISOString(),
      };
      uploads.set(uploadId, record);

      responded = true;
      sendJson(res, 200, {
        uploadId,
        originalName,
        meta,
      });
    } catch (err) {
      failUpload(400, err.message || 'O arquivo enviado não é um vídeo válido.');
    }
  });
}

async function handleEstimate(req, res) {
  try {
    const body = await readJsonBody(req);
    const upload = uploads.get(body.uploadId);
    if (!upload) {
      return sendJson(res, 404, { error: 'Vídeo não encontrado. Envie o arquivo novamente.' });
    }
    const plan = calculateEncodingPlan(upload.meta, body.options || {});
    return sendJson(res, 200, { plan });
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}

async function handleCompress(req, res) {
  if (!ffmpegStatus.available) {
    return sendJson(res, 503, { error: 'FFmpeg não está disponível neste servidor.' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }

  const upload = uploads.get(body.uploadId);
  if (!upload || !fs.existsSync(upload.filePath)) {
    return sendJson(res, 404, { error: 'Vídeo de origem não encontrado. Faça o upload novamente.' });
  }

  const options = body.options || {};
  let plan;
  try {
    plan = calculateEncodingPlan(upload.meta, options);
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }

  const jobId = crypto.randomBytes(8).toString('hex');
  const outputPath = path.join(OUTPUTS_DIR, `${jobId}.mp4`);
  const abortController = new AbortController();

  const job = {
    id: jobId,
    uploadId: upload.id,
    originalName: upload.originalName,
    outputPath,
    downloadName: null,
    options,
    plan,
    status: 'running',
    progress: {
      phase: 'starting',
      phaseLabel: 'Iniciando compressão...',
      pass: 1,
      totalPasses: plan.twoPass ? 2 : 1,
      percent: 0,
      speed: 0,
      etaSec: null,
      elapsedSec: 0,
    },
    result: null,
    error: null,
    createdAt: new Date().toISOString(),
    abortController,
    sseClients: new Set(),
  };

  jobs.set(jobId, job);

  // Start async compression
  compressVideo({
    inputPath: upload.filePath,
    outputPath,
    options,
    tempDir: PASSLOGS_DIR,
    signal: abortController.signal,
    onProgress: (progress) => {
      job.progress = progress;
      broadcastJobEvent(job, 'progress', progress);
    },
  })
    .then((result) => {
      job.status = 'completed';
      job.result = result;
      job.downloadName = buildDownloadFilename(upload.originalName, result.output.sizeBytes);
      job.progress = {
        phase: 'done',
        phaseLabel: 'Compressão concluída!',
        pass: plan.twoPass ? 2 : 1,
        totalPasses: plan.twoPass ? 2 : 1,
        percent: 100,
        speed: 0,
        etaSec: 0,
        elapsedSec: result.processingSec,
      };
      broadcastJobEvent(job, 'done', serializeJob(job));
      for (const client of job.sseClients) {
        try { client.end(); } catch (_) {}
      }
      job.sseClients.clear();
    })
    .catch((err) => {
      if (err.message === 'CANCELLED' || abortController.signal.aborted) {
        job.status = 'cancelled';
        job.error = 'Compressão cancelada pelo usuário.';
        broadcastJobEvent(job, 'cancelled', serializeJob(job));
      } else {
        job.status = 'error';
        job.error = err.message || 'Erro inesperado durante a compressão.';
        broadcastJobEvent(job, 'error_event', serializeJob(job));
      }
      for (const client of job.sseClients) {
        try { client.end(); } catch (_) {}
      }
      job.sseClients.clear();
    });

  return sendJson(res, 202, {
    jobId,
    job: serializeJob(job),
  });
}

function handleJobEvents(req, res, jobId) {
  const job = jobs.get(jobId);
  if (!job) {
    return sendJson(res, 404, { error: 'Tarefa de compressão não encontrada.' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  if (job.status === 'completed') {
    res.write(`event: done\ndata: ${JSON.stringify(serializeJob(job))}\n\n`);
    return res.end();
  }
  if (job.status === 'cancelled') {
    res.write(`event: cancelled\ndata: ${JSON.stringify(serializeJob(job))}\n\n`);
    return res.end();
  }
  if (job.status === 'error') {
    res.write(`event: error_event\ndata: ${JSON.stringify(serializeJob(job))}\n\n`);
    return res.end();
  }

  // Send immediate snapshot
  res.write(`event: progress\ndata: ${JSON.stringify(job.progress)}\n\n`);
  job.sseClients.add(res);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      clearInterval(keepAlive);
      job.sseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    job.sseClients.delete(res);
  });
}

function handleJobDownload(req, res, jobId) {
  const job = jobs.get(jobId);
  if (!job || job.status !== 'completed' || !fs.existsSync(job.outputPath)) {
    return sendJson(res, 404, { error: 'Arquivo comprimido não disponível.' });
  }

  const stat = fs.statSync(job.outputPath);
  const filename = job.downloadName || `video_comprimido.mp4`;
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_');
  const encodedFilename = encodeURIComponent(filename);

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFilename}`,
    'Cache-Control': 'no-store',
  });

  const stream = fs.createReadStream(job.outputPath);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method.toUpperCase();

    // API Routes
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        ffmpeg: ffmpegStatus,
        activeJobs: Array.from(jobs.values()).filter((j) => j.status === 'running').length,
        totalJobs: jobs.size,
      });
    }

    if (method === 'POST' && pathname === '/api/upload') {
      return await handleUpload(req, res);
    }

    if (method === 'POST' && pathname === '/api/estimate') {
      return await handleEstimate(req, res);
    }

    if (method === 'POST' && pathname === '/api/compress') {
      return await handleCompress(req, res);
    }

    if (method === 'GET' && pathname === '/api/jobs') {
      const list = Array.from(jobs.values())
        .map(serializeJob)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return sendJson(res, 200, { jobs: list });
    }

    // Dynamic API routes
    const uploadStreamMatch = pathname.match(/^\/api\/uploads\/([a-f0-9]+)\/stream$/);
    if (method === 'GET' && uploadStreamMatch) {
      const upload = uploads.get(uploadStreamMatch[1]);
      if (!upload) return sendJson(res, 404, { error: 'Upload não encontrado.' });
      const ext = path.extname(upload.filePath).toLowerCase();
      return streamVideoWithRange(req, res, upload.filePath, MIME_TYPES[ext] || 'video/mp4');
    }

    const uploadDeleteMatch = pathname.match(/^\/api\/uploads\/([a-f0-9]+)$/);
    if (method === 'DELETE' && uploadDeleteMatch) {
      const uploadId = uploadDeleteMatch[1];
      const upload = uploads.get(uploadId);
      if (!upload) return sendJson(res, 404, { error: 'Upload não encontrado.' });
      const inUse = Array.from(jobs.values()).some((j) => j.uploadId === uploadId && j.status === 'running');
      if (inUse) return sendJson(res, 409, { error: 'Este vídeo está sendo comprimido no momento.' });
      safeUnlink(upload.filePath);
      uploads.delete(uploadId);
      return sendJson(res, 200, { ok: true });
    }

    const jobEventsMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/events$/);
    if (method === 'GET' && jobEventsMatch) {
      return handleJobEvents(req, res, jobEventsMatch[1]);
    }

    const jobCancelMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/cancel$/);
    if (method === 'POST' && jobCancelMatch) {
      const job = jobs.get(jobCancelMatch[1]);
      if (!job) return sendJson(res, 404, { error: 'Tarefa não encontrada.' });
      if (job.status === 'running') {
        job.abortController.abort();
      }
      return sendJson(res, 200, { ok: true, status: 'cancelling' });
    }

    const jobStreamMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/stream$/);
    if (method === 'GET' && jobStreamMatch) {
      const job = jobs.get(jobStreamMatch[1]);
      if (!job || job.status !== 'completed') {
        return sendJson(res, 404, { error: 'Vídeo comprimido não disponível.' });
      }
      return streamVideoWithRange(req, res, job.outputPath, 'video/mp4');
    }

    const jobDownloadMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/download$/);
    if (method === 'GET' && jobDownloadMatch) {
      return handleJobDownload(req, res, jobDownloadMatch[1]);
    }

    const jobSingleMatch = pathname.match(/^\/api\/jobs\/([a-f0-9]+)$/);
    if (jobSingleMatch) {
      const jobId = jobSingleMatch[1];
      const job = jobs.get(jobId);
      if (!job) return sendJson(res, 404, { error: 'Tarefa não encontrada.' });

      if (method === 'GET') {
        return sendJson(res, 200, { job: serializeJob(job) });
      }
      if (method === 'DELETE') {
        if (job.status === 'running') {
          job.abortController.abort();
        }
        safeUnlink(job.outputPath);
        jobs.delete(jobId);
        return sendJson(res, 200, { ok: true });
      }
    }

    // Static assets
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 404, { error: 'Rota não encontrada.' });
  } catch (err) {
    console.error('[Erro Interno]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Erro interno no servidor.' });
    }
  }
});

// Cleanup leftover temp files older than 6 hours periodically
function cleanupOldTempFiles() {
  const maxAgeMs = 6 * 60 * 60 * 1000;
  const now = Date.now();
  for (const dir of [UPLOADS_DIR, OUTPUTS_DIR, PASSLOGS_DIR]) {
    try {
      const entries = fs.readdirSync(dir);
      for (const name of entries) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > maxAgeMs) {
          safeUnlink(full);
        }
      }
    } catch (_) {}
  }
}

async function startServer(port = PORT) {
  ffmpegStatus = await checkFfmpeg();
  cleanupOldTempFiles();

  // Clean leftover passlogs from previous runs
  safeUnlink(PASSLOGS_DIR);
  fs.mkdirSync(PASSLOGS_DIR, { recursive: true });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const actualPort = server.address().port;
      console.log('');
      console.log('======================================================');
      console.log('  CompactaMP4 - Compressor de Vídeos MP4 (2-Pass)');
      console.log('======================================================');
      console.log(`  URL:     http://${HOST}:${actualPort}`);
      console.log(`  FFmpeg:  ${ffmpegStatus.available ? ffmpegStatus.version : 'NÃO ENCONTRADO'}`);
      console.log('  Pressione Ctrl+C para encerrar.');
      console.log('======================================================');
      console.log('');
      resolve({ server, port: actualPort, host: HOST });
    });
  });
}

function shutdown() {
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      job.abortController.abort();
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Falha ao iniciar servidor:', err.message);
    process.exit(1);
  });
}

module.exports = { server, startServer, UPLOADS_DIR, OUTPUTS_DIR };
