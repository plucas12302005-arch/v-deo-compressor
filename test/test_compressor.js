'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const {
  BYTES_PER_MB,
  formatBytes,
  checkFfmpeg,
  probeVideo,
  calculateEncodingPlan,
  compressVideo,
  safeUnlink,
} = require('../src/compressor');
const { startServer } = require('../server');

const TEST_DIR = path.join(__dirname, '.tmp_test_artifacts');

function generateSyntheticMp4(outputPath, { duration = 8, width = 1280, height = 720, withAudio = true, bitrate = '10M' } = {}) {
  // Use animated noise + moving test pattern so encoder actually spends high bitrate (~10 Mbps = ~10 MB for 8s)
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=30:duration=${duration},noise=alls=20:allf=t+u`,
  ];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`);
  }
  args.push(
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-b:v', bitrate,
    '-minrate', bitrate,
    '-maxrate', bitrate,
    '-bufsize', '2M',
    '-pix_fmt', 'yuv420p'
  );
  if (withAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k');
  }
  args.push('-movflags', '+faststart', outputPath);
  execFileSync('ffmpeg', args, { windowsHide: true });
}

function httpRequest(options, bodyBuffer = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf });
      });
    });
    req.on('error', reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

async function runTests() {
  console.log('=== Iniciando Testes Automatizados do CompactaMP4 ===\n');
  safeUnlink(TEST_DIR);
  fs.mkdirSync(TEST_DIR, { recursive: true });

  try {
    // 1. Check FFmpeg
    const ff = await checkFfmpeg();
    assert.strictEqual(ff.available, true, 'FFmpeg/FFprobe devem estar disponíveis');
    console.log(`[PASS] 1. FFmpeg disponível (${ff.version})`);

    // 2. Generate ~10 MB test MP4 (simulating 5:1 compression ratio like 100 MB -> 20 MB)
    const sampleWithAudio = path.join(TEST_DIR, 'sample_10mb.mp4');
    generateSyntheticMp4(sampleWithAudio, { duration: 8, width: 1280, height: 720, withAudio: true, bitrate: '10M' });
    const meta1 = await probeVideo(sampleWithAudio);
    assert.ok(meta1.sizeBytes > 7 * BYTES_PER_MB, `Vídeo de teste deve ter > 7 MB (atual: ${formatBytes(meta1.sizeBytes)})`);
    assert.strictEqual(meta1.hasAudio, true);
    console.log(`[PASS] 2. Vídeo sintético gerado: ${formatBytes(meta1.sizeBytes)} (${meta1.width}x${meta1.height}, ${meta1.duration.toFixed(1)}s, com áudio)`);

    // 3. Test 5:1 target-size compression (20% of original, exact same ratio as 100MB -> 20MB!)
    const target2MB = 2.0;
    const out2MB = path.join(TEST_DIR, 'out_2mb.mp4');
    let lastPct = 0;
    const res1 = await compressVideo({
      inputPath: sampleWithAudio,
      outputPath: out2MB,
      options: { mode: 'target_size', targetMB: target2MB, preset: 'veryfast', resolution: 'auto' },
      tempDir: path.join(TEST_DIR, 'passlogs'),
      onProgress: (p) => { lastPct = Math.max(lastPct, p.percent); },
    });
    assert.ok(fs.existsSync(out2MB), 'Arquivo comprimido deve existir');
    assert.ok(res1.output.sizeBytes <= target2MB * BYTES_PER_MB,
      `Tamanho final (${formatBytes(res1.output.sizeBytes)}) excedeu o alvo de ${target2MB} MB`);
    assert.ok(res1.output.sizeBytes >= target2MB * BYTES_PER_MB * 0.70,
      `Tamanho final (${formatBytes(res1.output.sizeBytes)}) ficou baixo demais em relação ao alvo ${target2MB} MB`);
    assert.strictEqual(res1.withinTarget, true);
    assert.strictEqual(res1.output.hasAudio, true);
    assert.strictEqual(lastPct, 100);
    console.log(`[PASS] 3. Compressão 2-Pass (5:1): ${formatBytes(res1.input.sizeBytes)} -> ${formatBytes(res1.output.sizeBytes)} (-${res1.reductionPercent}%) em ${res1.processingSec}s [Alvo <= ${target2MB} MB]`);

    // 4. Test silent video (no audio track) + percentage mode (-80%)
    const sampleSilent = path.join(TEST_DIR, 'sample_silent.mp4');
    generateSyntheticMp4(sampleSilent, { duration: 5, width: 1280, height: 720, withAudio: false, bitrate: '8M' });
    const outSilent = path.join(TEST_DIR, 'out_silent.mp4');
    const resSilent = await compressVideo({
      inputPath: sampleSilent,
      outputPath: outSilent,
      options: { mode: 'percentage', reductionPercent: 80, preset: 'veryfast' },
      tempDir: path.join(TEST_DIR, 'passlogs'),
    });
    assert.strictEqual(resSilent.input.hasAudio, false);
    assert.strictEqual(resSilent.output.hasAudio, false);
    assert.strictEqual(resSilent.withinTarget, true);
    assert.ok(resSilent.reductionPercent >= 78, `Redução esperada >= 78%, obtida ${resSilent.reductionPercent}%`);
    console.log(`[PASS] 4. Vídeo sem áudio (-80%): ${formatBytes(resSilent.input.sizeBytes)} -> ${formatBytes(resSilent.output.sizeBytes)} (-${resSilent.reductionPercent}%)`);

    // 5. Test H.265 / HEVC 2-Pass on Windows (verifies no colon drive-letter path bug)
    const outHevc = path.join(TEST_DIR, 'out_hevc.mp4');
    const resHevc = await compressVideo({
      inputPath: sampleSilent,
      outputPath: outHevc,
      options: { mode: 'target_size', targetMB: 1.0, codec: 'libx265', preset: 'ultrafast' },
      tempDir: path.join(TEST_DIR, 'passlogs'),
    });
    assert.strictEqual(resHevc.output.videoCodec, 'hevc');
    assert.strictEqual(resHevc.withinTarget, true);
    console.log(`[PASS] 5. Compressão H.265 2-Pass: ${formatBytes(resHevc.input.sizeBytes)} -> ${formatBytes(resHevc.output.sizeBytes)} (codec=${resHevc.output.videoCodec})`);

    // 6. Test CRF mode
    const outCrf = path.join(TEST_DIR, 'out_crf.mp4');
    const resCrf = await compressVideo({
      inputPath: sampleSilent,
      outputPath: outCrf,
      options: { mode: 'crf', crf: 32, preset: 'veryfast' },
      tempDir: path.join(TEST_DIR, 'passlogs'),
    });
    assert.ok(resCrf.output.sizeBytes < resCrf.input.sizeBytes);
    console.log(`[PASS] 6. Modo CRF 32: ${formatBytes(resCrf.input.sizeBytes)} -> ${formatBytes(resCrf.output.sizeBytes)} (-${resCrf.reductionPercent}%)`);

    // 7. Test impossible tiny target rejection
    let threwTiny = false;
    try {
      calculateEncodingPlan({ ...meta1, duration: 7200 }, { mode: 'target_size', targetMB: 1 });
    } catch (e) {
      threwTiny = true;
    }
    assert.strictEqual(threwTiny, true, 'Deve rejeitar alvo fisicamente impossível (1 MB para 2h)');
    console.log('[PASS] 7. Validação de tamanho alvo impossível rejeitada corretamente');

    // 8. Test CLI end-to-end
    const outCli = path.join(TEST_DIR, 'out_cli.mp4');
    execFileSync('node', [
      path.join(__dirname, '..', 'cli.js'),
      sampleSilent,
      '--alvo', '1.2',
      '--preset', 'veryfast',
      '-o', outCli,
    ], { windowsHide: true });
    const cliMeta = await probeVideo(outCli);
    assert.ok(cliMeta.sizeBytes <= 1.2 * BYTES_PER_MB);
    console.log(`[PASS] 8. CLI end-to-end: saída ${formatBytes(cliMeta.sizeBytes)} (<= 1.2 MB)`);

    // 9. Test HTTP Server end-to-end (health, invalid upload, real upload, estimate, compress, SSE, Range stream, download, delete)
    const { server, port, host } = await startServer(0);
    try {
      // Health
      const healthRes = await httpRequest({ hostname: host, port, path: '/api/health', method: 'GET' });
      assert.strictEqual(healthRes.status, 200);
      const healthJson = JSON.parse(healthRes.body.toString());
      assert.strictEqual(healthJson.ok, true);

      // Invalid upload should return 400
      const badUpload = await httpRequest(
        {
          hostname: host,
          port,
          path: '/api/upload',
          method: 'POST',
          headers: { 'X-File-Name': 'fake.mp4', 'Content-Type': 'video/mp4' },
        },
        Buffer.from('isto nao e um video mp4 valido')
      );
      assert.strictEqual(badUpload.status, 400);

      // Valid upload
      const videoBuf = fs.readFileSync(sampleWithAudio);
      const uploadRes = await httpRequest(
        {
          hostname: host,
          port,
          path: '/api/upload',
          method: 'POST',
          headers: {
            'X-File-Name': encodeURIComponent('meu vídeo 100mb.mp4'),
            'Content-Type': 'video/mp4',
            'Content-Length': videoBuf.length,
          },
        },
        videoBuf
      );
      assert.strictEqual(uploadRes.status, 200);
      const uploadJson = JSON.parse(uploadRes.body.toString());
      assert.ok(uploadJson.uploadId);

      // Estimate
      const estBody = Buffer.from(JSON.stringify({
        uploadId: uploadJson.uploadId,
        options: { mode: 'target_size', targetMB: 2, preset: 'veryfast' },
      }));
      const estRes = await httpRequest(
        {
          hostname: host,
          port,
          path: '/api/estimate',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': estBody.length },
        },
        estBody
      );
      assert.strictEqual(estRes.status, 200);
      const estJson = JSON.parse(estRes.body.toString());
      assert.strictEqual(estJson.plan.twoPass, true);

      // Compress
      const compRes = await httpRequest(
        {
          hostname: host,
          port,
          path: '/api/compress',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': estBody.length },
        },
        estBody
      );
      assert.strictEqual(compRes.status, 202);
      const { jobId } = JSON.parse(compRes.body.toString());

      // Wait for SSE done event
      const finalJob = await new Promise((resolve, reject) => {
        const req = http.get({ hostname: host, port, path: `/api/jobs/${jobId}/events` }, (res) => {
          assert.strictEqual(res.statusCode, 200);
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const blocks = buf.split('\n\n');
            buf = blocks.pop() || '';
            for (const block of blocks) {
              const evMatch = block.match(/event:\s*(\S+)/);
              const dataMatch = block.match(/data:\s*(.+)/);
              if (evMatch && dataMatch) {
                if (evMatch[1] === 'done') return resolve(JSON.parse(dataMatch[1]));
                if (evMatch[1] === 'error_event') return reject(new Error(dataMatch[1]));
              }
            }
          });
        });
        req.on('error', reject);
      });

      assert.strictEqual(finalJob.status, 'completed');
      assert.strictEqual(finalJob.result.withinTarget, true);

      // Verify HTTP Range preview streaming (206 Partial Content)
      const rangeRes = await httpRequest({
        hostname: host,
        port,
        path: `/api/jobs/${jobId}/stream`,
        method: 'GET',
        headers: { Range: 'bytes=0-1023' },
      });
      assert.strictEqual(rangeRes.status, 206);
      assert.strictEqual(rangeRes.body.length, 1024);

      // Verify download endpoint
      const dlRes = await httpRequest({
        hostname: host,
        port,
        path: `/api/jobs/${jobId}/download`,
        method: 'GET',
      });
      assert.strictEqual(dlRes.status, 200);
      assert.strictEqual(dlRes.body.length, finalJob.result.output.sizeBytes);
      assert.ok(dlRes.body.length <= 2 * BYTES_PER_MB);

      // Verify downloaded bytes are a valid MP4 via ffprobe
      const dlFile = path.join(TEST_DIR, 'downloaded_check.mp4');
      fs.writeFileSync(dlFile, dlRes.body);
      const dlMeta = await probeVideo(dlFile);
      assert.ok(dlMeta.duration > 7 && dlMeta.duration < 9);

      // Clean up server job & upload
      await httpRequest({ hostname: host, port, path: `/api/jobs/${jobId}`, method: 'DELETE' });
      await httpRequest({ hostname: host, port, path: `/api/uploads/${uploadJson.uploadId}`, method: 'DELETE' });

      console.log(`[PASS] 9. Servidor HTTP + Upload + SSE + Range 206 + Download MP4 validado (${formatBytes(dlRes.body.length)} <= 2.00 MB)`);
    } finally {
      server.close();
    }

    console.log('\n=== TODOS OS 9 TESTES PASSARAM COM 100% DE SUCESSO! ===\n');
  } finally {
    safeUnlink(TEST_DIR);
  }
}

runTests().catch((err) => {
  console.error('\n[FAIL] Teste falhou:', err);
  safeUnlink(TEST_DIR);
  process.exit(1);
});
