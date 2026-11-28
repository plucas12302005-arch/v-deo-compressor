#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const {
  formatBytes,
  checkFfmpeg,
  probeVideo,
  calculateEncodingPlan,
  compressVideo,
} = require('./src/compressor');

function printHelp() {
  console.log(`
CompactaMP4 CLI - Compressor de Vídeos MP4 com Precisão de Tamanho (2-Pass)

Uso:
  node cli.js <video.mp4> --alvo <MB> [opções]
  node cli.js <video.mp4> --reducao <%> [opções]
  node cli.js <video.mp4> --crf <16-45> [opções]

Exemplos:
  node cli.js aula_100mb.mp4 --alvo 20
  node cli.js aula_100mb.mp4 -t 20 -o aula_20mb.mp4 --codec h265
  node cli.js video.mp4 --reducao 80 --resolucao 720

Opções:
  -t, --alvo <MB>         Tamanho máximo desejado em MB (ex: 20)
  -r, --reducao <%>       Porcentagem de redução de tamanho (ex: 80 para 100MB -> 20MB)
  --crf <num>             Modo qualidade constante (16 a 45; padrão 28)
  -o, --saida <caminho>   Caminho do arquivo MP4 de saída
  --codec <h264|h265>     Codec de vídeo (padrão: h264)
  --preset <velocidade>   veryfast | fast | medium | slow (padrão: medium)
  --resolucao <valor>     auto | original | 1080 | 720 | 480 | 360 (padrão: auto)
  --audio <valor>         auto | 128 | 96 | 64 | mute (padrão: auto)
  -h, --help              Exibe esta ajuda
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    return { help: true };
  }

  let input = null;
  let output = null;
  const options = {
    mode: 'target_size',
    codec: 'libx264',
    preset: 'medium',
    resolution: 'auto',
    audioMode: 'auto',
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-t' || a === '--alvo' || a === '--target') {
      options.mode = 'target_size';
      options.targetMB = Number(args[++i]);
    } else if (a === '-r' || a === '--reducao' || a === '--reduction') {
      options.mode = 'percentage';
      options.reductionPercent = Number(args[++i]);
    } else if (a === '--crf') {
      options.mode = 'crf';
      options.crf = Number(args[++i]);
    } else if (a === '-o' || a === '--saida' || a === '--output') {
      output = args[++i];
    } else if (a === '--codec') {
      const c = String(args[++i] || '').toLowerCase();
      options.codec = (c === 'h265' || c === 'hevc' || c === 'libx265') ? 'libx265' : 'libx264';
    } else if (a === '--preset') {
      options.preset = args[++i];
    } else if (a === '--resolucao' || a === '--resolution') {
      options.resolution = args[++i];
    } else if (a === '--audio') {
      options.audioMode = args[++i];
    } else if (!a.startsWith('-') && !input) {
      input = a;
    } else if (!a.startsWith('-') && !options.targetMB && options.mode === 'target_size') {
      // Allow shorthand: node cli.js input.mp4 20
      const maybeMb = Number(a);
      if (Number.isFinite(maybeMb) && maybeMb > 0) {
        options.targetMB = maybeMb;
      }
    }
  }

  return { input, output, options };
}

async function main() {
  const parsed = parseArgs(process.argv);
  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  if (!parsed.input) {
    console.error('Erro: informe o caminho do arquivo MP4 de entrada.');
    printHelp();
    process.exit(1);
  }

  const inputPath = path.resolve(parsed.input);
  if (!fs.existsSync(inputPath)) {
    console.error(`Erro: arquivo não encontrado -> ${inputPath}`);
    process.exit(1);
  }

  const ff = await checkFfmpeg();
  if (!ff.available) {
    console.error('Erro: FFmpeg/FFprobe não encontrado no PATH.');
    process.exit(1);
  }

  const meta = await probeVideo(inputPath);
  if (parsed.options.mode === 'target_size' && !parsed.options.targetMB) {
    // Default to 20% of original size (80% reduction) if not specified
    parsed.options.targetMB = Number((meta.sizeMB * 0.2).toFixed(2));
  }

  const plan = calculateEncodingPlan(meta, parsed.options);

  const ext = path.extname(inputPath);
  const stem = path.basename(inputPath, ext);
  const defaultSuffix = plan.targetMB ? `_${plan.targetMB}MB` : `_crf${plan.crf}`;
  const outputPath = parsed.output
    ? path.resolve(parsed.output)
    : path.join(path.dirname(inputPath), `${stem}_comprimido${defaultSuffix}.mp4`);

  console.log(`\nEntrada:   ${inputPath}`);
  console.log(`Original:  ${formatBytes(meta.sizeBytes)} | ${meta.width}x${meta.height} @ ${meta.fps}fps | ${meta.duration.toFixed(1)}s`);
  console.log(`Plano:     ${plan.twoPass ? `Alvo <= ${plan.targetMB} MB (${plan.videoKbps} kbps vídeo + ${plan.audioKbps} kbps áudio)` : `CRF ${plan.crf}`}`);
  console.log(`Saída:     ${plan.targetWidth}x${plan.targetHeight} | ${plan.codec} (${plan.preset}) | Qualidade estimada: ${plan.qualityRating}\n`);

  const result = await compressVideo({
    inputPath,
    outputPath,
    options: parsed.options,
    onProgress: (p) => {
      const barWidth = 28;
      const filled = Math.round((p.percent / 100) * barWidth);
      const bar = '#'.repeat(filled) + '-'.repeat(barWidth - filled);
      const speedStr = p.speed > 0 ? `${p.speed.toFixed(1)}x` : '...';
      const etaStr = p.etaSec !== null && p.etaSec > 0 ? `ETA ${Math.ceil(p.etaSec)}s` : '';
      process.stdout.write(`\r[${bar}] ${String(p.percent).padStart(3)}% | ${p.phaseLabel} (${speedStr}) ${etaStr}   `);
    },
  });

  console.log('\n\nCompressão concluída com sucesso!');
  console.log(`Arquivo:   ${outputPath}`);
  console.log(`Original:  ${formatBytes(result.input.sizeBytes)}`);
  console.log(`Final:     ${formatBytes(result.output.sizeBytes)} (-${result.reductionPercent}% | ${formatBytes(result.savedBytes)} economizados)`);
  console.log(`Tempo:     ${result.processingSec}s\n`);
}

main().catch((err) => {
  console.error(`\nErro: ${err.message}`);
  process.exit(1);
});
