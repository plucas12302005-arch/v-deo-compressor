'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BYTES_PER_MB = 1024 * 1024;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Formats bytes into human-readable MB / KB / GB string.
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < BYTES_PER_MB * 1024) return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`;
  return `${(bytes / (BYTES_PER_MB * 1024)).toFixed(2)} GB`;
}

/**
 * Checks whether ffmpeg and ffprobe are available on PATH.
 */
function checkFfmpeg() {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { windowsHide: true }, (err, stdout) => {
      if (err) {
        return resolve({ available: false, error: err.message });
      }
      const firstLine = (stdout || '').split(/\r?\n/)[0] || '';
      const versionMatch = firstLine.match(/ffmpeg version\s+([^\s]+)/i);
      const version = versionMatch ? versionMatch[1] : 'unknown';

      execFile('ffprobe', ['-version'], { windowsHide: true }, (probeErr) => {
        if (probeErr) {
          return resolve({ available: false, error: 'ffprobe não encontrado no PATH.' });
        }
        resolve({ available: true, version, banner: firstLine });
      });
    });
  });
}

/**
 * Parses FFmpeg rational frame rate string (e.g. "30000/1001" -> 29.97).
 */
function parseFraction(str) {
  if (!str || typeof str !== 'string') return 0;
  if (str.includes('/')) {
    const [num, den] = str.split('/').map(Number);
    if (!den || !Number.isFinite(num) || !Number.isFinite(den)) return 0;
    return num / den;
  }
  const n = Number(str);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Extracts rotation degrees from an ffprobe video stream if present.
 */
function extractRotation(videoStream) {
  if (!videoStream) return 0;
  if (videoStream.tags && videoStream.tags.rotate) {
    const r = parseInt(videoStream.tags.rotate, 10);
    if (Number.isFinite(r)) return ((r % 360) + 360) % 360;
  }
  if (Array.isArray(videoStream.side_data_list)) {
    for (const sd of videoStream.side_data_list) {
      if (typeof sd.rotation === 'number') {
        return ((sd.rotation % 360) + 360) % 360;
      }
    }
  }
  return 0;
}

/**
 * Probes a video file using ffprobe and returns normalized metadata.
 */
function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(filePath)) {
      return reject(new Error('Arquivo não encontrado.'));
    }

    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];

    execFile('ffprobe', args, { windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`Não foi possível analisar o arquivo de vídeo: ${stderr || err.message}`));
      }

      let data;
      try {
        data = JSON.parse(stdout);
      } catch (parseErr) {
        return reject(new Error('Resposta inválida do ffprobe ao analisar o vídeo.'));
      }

      const streams = Array.isArray(data.streams) ? data.streams : [];
      const format = data.format || {};
      const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
      const audioStream = streams.find((s) => s.codec_type === 'audio');

      if (!videoStream) {
        return reject(new Error('O arquivo enviado não contém uma faixa de vídeo válida.'));
      }

      const stat = fs.statSync(filePath);
      const sizeBytes = stat.size;
      const duration = Number(format.duration) || Number(videoStream.duration) || 0;

      if (!Number.isFinite(duration) || duration <= 0) {
        return reject(new Error('Não foi possível determinar a duração do vídeo. O arquivo pode estar corrompido.'));
      }

      const rawWidth = Number(videoStream.width) || 0;
      const rawHeight = Number(videoStream.height) || 0;
      const rotation = extractRotation(videoStream);
      const isRotated = rotation === 90 || rotation === 270;
      const width = isRotated ? rawHeight : rawWidth;
      const height = isRotated ? rawWidth : rawHeight;

      const fps = parseFraction(videoStream.avg_frame_rate) || parseFraction(videoStream.r_frame_rate) || 30;
      const totalBitrate = Number(format.bit_rate) || Math.round((sizeBytes * 8) / duration);
      const videoBitrate = Number(videoStream.bit_rate) || totalBitrate;
      const audioBitrate = audioStream ? (Number(audioStream.bit_rate) || 128000) : 0;

      resolve({
        sizeBytes,
        sizeMB: Number((sizeBytes / BYTES_PER_MB).toFixed(2)),
        duration,
        width,
        height,
        rawWidth,
        rawHeight,
        rotation,
        fps: Number(fps.toFixed(2)),
        videoCodec: videoStream.codec_name || 'unknown',
        pixFmt: videoStream.pix_fmt || 'yuv420p',
        totalBitrate,
        videoBitrate,
        hasAudio: Boolean(audioStream),
        audioCodec: audioStream ? audioStream.codec_name : null,
        audioBitrate,
        audioChannels: audioStream ? (Number(audioStream.channels) || 2) : 0,
        formatName: format.format_name || 'mp4',
      });
    });
  });
}

/**
 * Computes optimal encoding parameters (video bitrate, audio bitrate, resolution, fps)
 * for a given video metadata and user options.
 */
function calculateEncodingPlan(meta, options = {}) {
  const mode = options.mode || 'target_size'; // 'target_size' | 'percentage' | 'crf'
  const codec = options.codec === 'libx265' ? 'libx265' : 'libx264';
  const speedPreset = ['ultrafast', 'veryfast', 'fast', 'medium', 'slow'].includes(options.preset)
    ? options.preset
    : 'medium';
  const resolutionMode = options.resolution || 'auto'; // 'auto' | 'original' | '1080' | '720' | '480' | '360'
  const audioMode = options.audioMode || 'auto'; // 'auto' | '128' | '96' | '64' | 'mute'

  const duration = meta.duration;
  const origShortSide = Math.min(meta.width, meta.height);
  const isPortrait = meta.height > meta.width;

  // Determine target MB for target_size / percentage modes
  let targetMB = null;
  let targetLimitBytes = null;

  if (mode === 'target_size') {
    targetMB = Number(options.targetMB);
    if (!Number.isFinite(targetMB) || targetMB <= 0) {
      throw new Error('Informe um tamanho alvo válido em MB (maior que 0).');
    }
    targetLimitBytes = Math.floor(targetMB * BYTES_PER_MB);
  } else if (mode === 'percentage') {
    const reductionPct = Number(options.reductionPercent);
    if (!Number.isFinite(reductionPct) || reductionPct <= 0 || reductionPct >= 99) {
      throw new Error('A porcentagem de redução deve estar entre 1% e 98%.');
    }
    const keepRatio = (100 - reductionPct) / 100;
    targetLimitBytes = Math.max(Math.floor(meta.sizeBytes * keepRatio), 100 * 1024);
    targetMB = Number((targetLimitBytes / BYTES_PER_MB).toFixed(2));
  }

  // CRF mode plan
  if (mode === 'crf') {
    const crfRaw = Number(options.crf);
    const crf = Number.isFinite(crfRaw) ? Math.min(45, Math.max(16, Math.round(crfRaw))) : 28;
    const muteAudio = !meta.hasAudio || audioMode === 'mute';
    let audioKbps = 0;
    let audioChannels = 2;
    if (!muteAudio) {
      if (audioMode === '128' || audioMode === '96' || audioMode === '64') {
        audioKbps = Number(audioMode);
      } else {
        audioKbps = crf >= 32 ? 96 : 128;
      }
      audioChannels = Math.min(meta.audioChannels || 2, 2);
    }

    const { targetWidth, targetHeight, scaleFilter } = computeScale(meta, resolutionMode, null, codec);

    return {
      mode: 'crf',
      codec,
      preset: speedPreset,
      crf,
      twoPass: false,
      targetMB: null,
      targetLimitBytes: null,
      videoBitrateBps: null,
      audioBitrateBps: audioKbps * 1000,
      audioKbps,
      audioChannels,
      muteAudio,
      targetWidth,
      targetHeight,
      scaleFilter,
      targetFps: null,
      qualityRating: crf <= 23 ? 'Excelente' : crf <= 28 ? 'Boa' : crf <= 33 ? 'Compacta' : 'Extrema',
      warnings: [],
    };
  }

  // Target-size / Percentage 2-Pass calculation
  const warnings = [];

  // Overhead margin: reserve ~5% for MP4 container muxing (moov atom, packet headers, VBR variance)
  // Plus a small fixed overhead (48 KB) so tiny files (< 2 MB) never overshoot.
  const safetyRatio = targetLimitBytes < 2 * BYTES_PER_MB ? 0.90 : 0.945;
  const budgetBytes = Math.max(targetLimitBytes * safetyRatio - 48 * 1024, targetLimitBytes * 0.80);
  const totalBps = (budgetBytes * 8) / duration;

  // Determine audio bitrate
  const muteAudio = !meta.hasAudio || audioMode === 'mute';
  let audioKbps = 0;
  let audioChannels = 2;

  if (!muteAudio) {
    if (audioMode === '128' || audioMode === '96' || audioMode === '64') {
      audioKbps = Number(audioMode);
      // Cap audio to at most 30% of total bitrate so video isn't starved
      const maxAudioKbps = Math.max(24, Math.floor((totalBps * 0.30) / 1000));
      if (audioKbps > maxAudioKbps) {
        audioKbps = maxAudioKbps;
        warnings.push(`Bitrate de áudio ajustado automaticamente para ${audioKbps} kbps para caber no tamanho alvo.`);
      }
    } else {
      // Smart adaptive audio bitrate
      if (totalBps >= 1_800_000) {
        audioKbps = 128;
      } else if (totalBps >= 900_000) {
        audioKbps = 96;
      } else if (totalBps >= 450_000) {
        audioKbps = 64;
      } else if (totalBps >= 200_000) {
        audioKbps = 48;
      } else {
        audioKbps = 32;
      }
      // Never exceed 25% of total bitrate
      audioKbps = Math.min(audioKbps, Math.max(24, Math.floor((totalBps * 0.25) / 1000)));
      // Never waste bits upscaling already low-bitrate audio
      if (meta.audioBitrate > 0) {
        const origAudioKbps = Math.ceil(meta.audioBitrate / 1000);
        if (origAudioKbps < audioKbps && origAudioKbps >= 32) {
          audioKbps = origAudioKbps;
        }
      }
    }

    audioChannels = audioKbps <= 48 ? 1 : Math.min(meta.audioChannels || 2, 2);
  }

  const audioBitrateBps = audioKbps * 1000;
  let videoBitrateBps = Math.floor(totalBps - audioBitrateBps);

  if (videoBitrateBps < 25_000) {
    const minRecommendedBytes = Math.ceil(((45_000 + (muteAudio ? 0 : 32_000)) * duration) / 8 / 0.94);
    const minRecommendedMB = (minRecommendedBytes / BYTES_PER_MB).toFixed(2);
    throw new Error(
      `Tamanho alvo (${targetMB} MB) é pequeno demais para um vídeo de ${Math.round(duration)}s. ` +
      `O mínimo recomendado para manter o vídeo reproduzível é ~${minRecommendedMB} MB` +
      (muteAudio ? '.' : ' (ou remova o áudio para reduzir ainda mais).')
    );
  }

  if (targetLimitBytes >= meta.sizeBytes) {
    warnings.push('O tamanho alvo escolhido é maior ou igual ao arquivo original.');
  }

  // Smart resolution & FPS optimization for low bitrates
  const { targetWidth, targetHeight, scaleFilter } = computeScale(meta, resolutionMode, videoBitrateBps, codec);

  let targetFps = null;
  if (resolutionMode === 'auto' && meta.fps > 31) {
    // At tighter bitrates, dropping 60fps -> 30fps doubles bits per frame
    const effectiveBpp = videoBitrateBps / (targetWidth * targetHeight * meta.fps);
    if (effectiveBpp < 0.065) {
      targetFps = 30;
    }
  }

  const finalFps = targetFps || meta.fps || 30;
  const bpp = videoBitrateBps / (targetWidth * targetHeight * finalFps);
  // H.265 is ~35% more efficient per bit than H.264
  const effectiveBpp = codec === 'libx265' ? bpp * 1.35 : bpp;

  let qualityRating = 'Boa';
  if (effectiveBpp >= 0.12) {
    qualityRating = 'Excelente';
  } else if (effectiveBpp >= 0.065) {
    qualityRating = 'Boa';
  } else if (effectiveBpp >= 0.035) {
    qualityRating = 'Compacta';
  } else {
    qualityRating = 'Extrema';
    warnings.push('Compressão muito agressiva: pode haver perda visível de nitidez.');
  }

  return {
    mode,
    codec,
    preset: speedPreset,
    crf: null,
    twoPass: true,
    targetMB,
    targetLimitBytes,
    budgetBytes: Math.floor(budgetBytes),
    videoBitrateBps,
    videoKbps: Math.round(videoBitrateBps / 1000),
    audioBitrateBps,
    audioKbps,
    audioChannels,
    muteAudio,
    targetWidth,
    targetHeight,
    isPortrait,
    origShortSide,
    scaleFilter,
    targetFps,
    effectiveBpp: Number(effectiveBpp.toFixed(4)),
    qualityRating,
    warnings,
  };
}

/**
 * Computes target resolution and FFmpeg scale filter preserving aspect ratio and even dimensions.
 */
function computeScale(meta, resolutionMode, videoBitrateBps, codec) {
  const w = meta.width;
  const h = meta.height;
  const isPortrait = h > w;
  const shortSide = Math.min(w, h);

  let desiredShortSide = shortSide;

  if (resolutionMode === 'original') {
    desiredShortSide = shortSide;
  } else if (resolutionMode === 'auto') {
    if (videoBitrateBps !== null) {
      // Efficiency multiplier for HEVC
      const equivBps = codec === 'libx265' ? videoBitrateBps * 1.35 : videoBitrateBps;
      if (equivBps < 180_000) {
        desiredShortSide = Math.min(shortSide, 360);
      } else if (equivBps < 450_000) {
        desiredShortSide = Math.min(shortSide, 480);
      } else if (equivBps < 1_100_000) {
        desiredShortSide = Math.min(shortSide, 720);
      } else if (equivBps < 2_800_000) {
        desiredShortSide = Math.min(shortSide, 1080);
      } else {
        desiredShortSide = shortSide;
      }
    }
  } else {
    const manual = parseInt(resolutionMode, 10);
    if (Number.isFinite(manual) && manual >= 240) {
      // Never upscale beyond original
      desiredShortSide = Math.min(shortSide, manual);
    }
  }

  // Round to even integer
  desiredShortSide = Math.max(240, Math.floor(desiredShortSide / 2) * 2);

  if (desiredShortSide >= shortSide) {
    const evenW = Math.floor(w / 2) * 2;
    const evenH = Math.floor(h / 2) * 2;
    return {
      targetWidth: evenW,
      targetHeight: evenH,
      scaleFilter: (w % 2 !== 0 || h % 2 !== 0) ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2' : null,
    };
  }

  const ratio = desiredShortSide / shortSide;
  const targetWidth = Math.max(2, Math.round((w * ratio) / 2) * 2);
  const targetHeight = Math.max(2, Math.round((h * ratio) / 2) * 2);

  const scaleFilter = isPortrait
    ? `scale=${desiredShortSide}:-2`
    : `scale=-2:${desiredShortSide}`;

  return { targetWidth, targetHeight, scaleFilter };
}

/**
 * Builds the -vf filter string from scale and optional fps.
 */
function buildVideoFilters(plan) {
  const filters = [];
  if (plan.scaleFilter) filters.push(plan.scaleFilter);
  if (plan.targetFps) filters.push(`fps=${plan.targetFps}`);
  return filters.length > 0 ? filters.join(',') : null;
}

/**
 * Runs a single FFmpeg invocation with structured progress parsing (-progress pipe:1).
 */
function runFfmpegStep(args, { duration, cwd, onProgress, onProcess, signal }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(new Error('CANCELLED'));
    }

    const fullArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args];
    const proc = spawn('ffmpeg', fullArgs, {
      cwd: cwd || undefined,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (onProcess) onProcess(proc);

    let stderrBuf = '';
    let stdoutBuf = '';
    let currentStats = { outTimeSec: 0, speed: 0, fps: 0, bitrate: '' };

    const onAbort = () => {
      try {
        proc.kill('SIGTERM');
      } catch (_) {}
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill('SIGKILL');
        } catch (_) {}
      }, 1500);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';

      for (const line of lines) {
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();

        if (key === 'out_time_us' || key === 'out_time_ms') {
          const us = Number(val);
          if (Number.isFinite(us) && us >= 0) {
            // FFmpeg reports both out_time_us and out_time_ms in microseconds in recent builds
            currentStats.outTimeSec = us / 1_000_000;
          }
        } else if (key === 'speed') {
          const sp = parseFloat(val.replace('x', ''));
          if (Number.isFinite(sp)) currentStats.speed = sp;
        } else if (key === 'fps') {
          const f = parseFloat(val);
          if (Number.isFinite(f)) currentStats.fps = f;
        } else if (key === 'bitrate') {
          currentStats.bitrate = val;
        } else if (key === 'progress') {
          const ratio = duration > 0 ? Math.min(1, Math.max(0, currentStats.outTimeSec / duration)) : 0;
          if (onProgress) {
            onProgress({
              ratio: val === 'end' ? 1 : ratio,
              outTimeSec: currentStats.outTimeSec,
              speed: currentStats.speed,
              fps: currentStats.fps,
              bitrate: currentStats.bitrate,
            });
          }
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 8000) {
        stderrBuf = stderrBuf.slice(-8000);
      }
    });

    proc.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`Falha ao executar FFmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) {
        return reject(new Error('CANCELLED'));
      }
      if (code !== 0) {
        return reject(new Error(`FFmpeg encerrou com código ${code}: ${stderrBuf.trim() || 'Erro desconhecido'}`));
      }
      resolve();
    });
  });
}

/**
 * Safely deletes a directory or file recursively without throwing.
 */
function safeUnlink(targetPath) {
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch (_) {}
}

/**
 * Main compression function.
 * Supports 2-pass exact target size (with overshoot correction safeguard) and single-pass CRF.
 */
async function compressVideo({
  inputPath,
  outputPath,
  options = {},
  tempDir,
  onProgress,
  onProcess,
  signal,
}) {
  const absInputPath = path.resolve(inputPath);
  const absOutputPath = path.resolve(outputPath);
  const startedAt = Date.now();
  const meta = await probeVideo(absInputPath);
  const plan = calculateEncodingPlan(meta, options);

  const outputDir = path.dirname(absOutputPath);
  fs.mkdirSync(outputDir, { recursive: true });

  const workTempDir = tempDir ? path.resolve(tempDir) : path.join(outputDir, '.passlogs');
  const jobPassDir = path.join(workTempDir, `pass_${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(jobPassDir, { recursive: true });

  // Use resolved paths everywhere so cwd: jobPassDir never breaks relative paths
  inputPath = absInputPath;
  outputPath = absOutputPath;

  const vf = buildVideoFilters(plan);
  const emit = (payload) => {
    if (onProgress) {
      const elapsedSec = (Date.now() - startedAt) / 1000;
      onProgress({ ...payload, elapsedSec });
    }
  };

  try {
    if (!plan.twoPass) {
      // Single-pass CRF mode
      emit({
        phase: 'encoding',
        phaseLabel: 'Comprimindo vídeo (Modo Qualidade CRF)...',
        pass: 1,
        totalPasses: 1,
        percent: 1,
        speed: 0,
        etaSec: null,
      });

      const args = [
        '-i', inputPath,
        '-map', '0:v:0',
      ];
      if (!plan.muteAudio) args.push('-map', '0:a:0?');
      if (vf) args.push('-vf', vf);

      args.push(
        '-c:v', plan.codec,
        '-crf', String(plan.crf),
        '-preset', plan.preset,
        '-pix_fmt', 'yuv420p'
      );

      if (plan.codec === 'libx265') {
        args.push('-tag:v', 'hvc1');
      }

      if (plan.muteAudio) {
        args.push('-an');
      } else {
        args.push('-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', String(plan.audioChannels));
      }

      args.push('-movflags', '+faststart', outputPath);

      await runFfmpegStep(args, {
        duration: meta.duration,
        onProcess,
        signal,
        onProgress: (p) => {
          const percent = Math.min(99, Math.max(1, Math.round(p.ratio * 98)));
          const remaining = p.speed > 0.05 ? Math.max(0, (meta.duration - p.outTimeSec) / p.speed) : null;
          emit({
            phase: 'encoding',
            phaseLabel: 'Comprimindo vídeo (Modo Qualidade CRF)...',
            pass: 1,
            totalPasses: 1,
            percent,
            speed: p.speed,
            etaSec: remaining,
          });
        },
      });
    } else {
      // 2-Pass exact target size mode
      const runTwoPass = async (videoBitrateBps, attemptLabel = '') => {
        const videoBitrateStr = String(Math.max(25_000, Math.round(videoBitrateBps)));
        const isCorrective = attemptLabel.length > 0;

        // Pass 1: Video analysis (0% -> 40% normally, or 80% -> 88% on corrective pass)
        const p1Start = isCorrective ? 82 : 0;
        const p1Span = isCorrective ? 6 : 38;
        const p2Start = isCorrective ? 88 : 38;
        const p2Span = isCorrective ? 11 : 60;

        emit({
          phase: 'pass1',
          phaseLabel: isCorrective
            ? `Ajuste fino de tamanho (Pass 1/2)...`
            : 'Analisando cenas e movimento (Pass 1/2)...',
          pass: 1,
          totalPasses: 2,
          percent: Math.max(1, p1Start),
          speed: 0,
          etaSec: null,
        });

        const pass1Args = [
          '-i', inputPath,
          '-map', '0:v:0',
        ];
        if (vf) pass1Args.push('-vf', vf);

        pass1Args.push(
          '-c:v', plan.codec,
          '-b:v', videoBitrateStr,
          '-preset', plan.preset,
          '-pix_fmt', 'yuv420p'
        );

        if (plan.codec === 'libx265') {
          pass1Args.push('-x265-params', 'pass=1:stats=x265_2pass.log:log-level=error');
        } else {
          pass1Args.push('-pass', '1', '-passlogfile', 'ffmpeg2pass');
        }

        pass1Args.push('-an', '-f', 'mp4', NULL_DEVICE);

        await runFfmpegStep(pass1Args, {
          duration: meta.duration,
          cwd: jobPassDir,
          onProcess,
          signal,
          onProgress: (p) => {
            const percent = Math.min(p1Start + p1Span, Math.max(1, Math.round(p1Start + p.ratio * p1Span)));
            const etaPass1 = p.speed > 0.05 ? Math.max(0, (meta.duration - p.outTimeSec) / p.speed) : null;
            // Rough estimate including Pass 2 (~1.5x Pass 1 duration)
            const totalEta = etaPass1 !== null && !isCorrective
              ? etaPass1 + (meta.duration / Math.max(0.2, p.speed * 0.65))
              : etaPass1;
            emit({
              phase: 'pass1',
              phaseLabel: isCorrective
                ? 'Ajuste fino de tamanho (Pass 1/2)...'
                : 'Analisando cenas e movimento (Pass 1/2)...',
              pass: 1,
              totalPasses: 2,
              percent,
              speed: p.speed,
              etaSec: totalEta,
            });
          },
        });

        // Pass 2: Precision encoding + audio + faststart
        emit({
          phase: 'pass2',
          phaseLabel: isCorrective
            ? 'Reajustando taxa de bits para garantir o limite (Pass 2/2)...'
            : 'Comprimindo com precisão de tamanho (Pass 2/2)...',
          pass: 2,
          totalPasses: 2,
          percent: p2Start,
          speed: 0,
          etaSec: null,
        });

        const pass2Args = [
          '-i', inputPath,
          '-map', '0:v:0',
        ];
        if (!plan.muteAudio) pass2Args.push('-map', '0:a:0?');
        if (vf) pass2Args.push('-vf', vf);

        pass2Args.push(
          '-c:v', plan.codec,
          '-b:v', videoBitrateStr,
          '-preset', plan.preset,
          '-pix_fmt', 'yuv420p'
        );

        if (plan.codec === 'libx265') {
          pass2Args.push('-x265-params', 'pass=2:stats=x265_2pass.log:log-level=error', '-tag:v', 'hvc1');
        } else {
          pass2Args.push('-pass', '2', '-passlogfile', 'ffmpeg2pass');
        }

        if (plan.muteAudio) {
          pass2Args.push('-an');
        } else {
          pass2Args.push('-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', String(plan.audioChannels));
        }

        pass2Args.push('-movflags', '+faststart', outputPath);

        await runFfmpegStep(pass2Args, {
          duration: meta.duration,
          cwd: jobPassDir,
          onProcess,
          signal,
          onProgress: (p) => {
            const percent = Math.min(99, Math.max(p2Start, Math.round(p2Start + p.ratio * p2Span)));
            const etaSec = p.speed > 0.05 ? Math.max(0, (meta.duration - p.outTimeSec) / p.speed) : null;
            emit({
              phase: 'pass2',
              phaseLabel: isCorrective
                ? 'Reajustando taxa de bits para garantir o limite (Pass 2/2)...'
                : 'Comprimindo com precisão de tamanho (Pass 2/2)...',
              pass: 2,
              totalPasses: 2,
              percent,
              speed: p.speed,
              etaSec,
            });
          },
        });
      };

      await runTwoPass(plan.videoBitrateBps);

      // Overshoot Safeguard: if actual output exceeded targetLimitBytes, run one corrective pass
      const firstStat = fs.statSync(outputPath);
      if (plan.targetLimitBytes && firstStat.size > plan.targetLimitBytes) {
        const audioBytesEst = (plan.audioBitrateBps * meta.duration) / 8;
        const actualVideoBytes = Math.max(firstStat.size - audioBytesEst, firstStat.size * 0.5);
        const desiredVideoBytes = Math.max(plan.targetLimitBytes * 0.94 - audioBytesEst, plan.targetLimitBytes * 0.4);
        const scaleFactor = Math.min(0.92, Math.max(0.35, desiredVideoBytes / actualVideoBytes));
        const adjustedVideoBps = Math.max(25_000, Math.floor(plan.videoBitrateBps * scaleFactor));

        // Clean passlog dir before corrective pass
        safeUnlink(jobPassDir);
        fs.mkdirSync(jobPassDir, { recursive: true });
        await runTwoPass(adjustedVideoBps, 'corrective');
      }
    }

    const outputMeta = await probeVideo(outputPath);
    const processingSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const savedBytes = Math.max(0, meta.sizeBytes - outputMeta.sizeBytes);
    const reductionPercent = meta.sizeBytes > 0
      ? Number((((meta.sizeBytes - outputMeta.sizeBytes) / meta.sizeBytes) * 100).toFixed(1))
      : 0;

    emit({
      phase: 'done',
      phaseLabel: 'Compressão concluída!',
      pass: plan.twoPass ? 2 : 1,
      totalPasses: plan.twoPass ? 2 : 1,
      percent: 100,
      speed: 0,
      etaSec: 0,
    });

    return {
      input: meta,
      output: outputMeta,
      plan,
      savedBytes,
      savedMB: Number((savedBytes / BYTES_PER_MB).toFixed(2)),
      reductionPercent,
      withinTarget: plan.targetLimitBytes ? outputMeta.sizeBytes <= plan.targetLimitBytes : true,
      processingSec,
    };
  } catch (err) {
    // Clean partial output on error/cancel
    safeUnlink(outputPath);
    throw err;
  } finally {
    safeUnlink(jobPassDir);
  }
}

module.exports = {
  BYTES_PER_MB,
  formatBytes,
  checkFfmpeg,
  probeVideo,
  calculateEncodingPlan,
  compressVideo,
  safeUnlink,
};
