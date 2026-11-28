'use strict';

(() => {
  const BYTES_PER_MB = 1024 * 1024;

  const state = {
    upload: null, // { uploadId, originalName, meta }
    mode: 'target_size', // 'target_size' | 'percentage' | 'crf'
    targetMB: 20,
    reductionPercent: 80,
    crf: 28,
    codec: 'libx264',
    resolution: 'auto',
    preset: 'medium',
    audioMode: 'auto',
    estimateValid: true,
    lastPlan: null,
    activeJobId: null,
    activeEventSource: null,
    currentResultJob: null,
    history: [],
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const views = {
    upload: $('viewUpload'),
    configure: $('viewConfigure'),
    progress: $('viewProgress'),
    result: $('viewResult'),
  };

  function showView(name) {
    Object.entries(views).forEach(([k, el]) => {
      el.classList.toggle('hidden', k !== name);
      el.classList.toggle('active', k === name);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < BYTES_PER_MB) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < BYTES_PER_MB * 1024) return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`;
    return `${(bytes / (BYTES_PER_MB * 1024)).toFixed(2)} GB`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(r).padStart(2, '0')}s`;
    if (m > 0) return `${m}m ${String(r).padStart(2, '0')}s`;
    return `${r}s`;
  }

  function formatBitrate(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return '--';
    if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
    return `${Math.round(bps / 1000)} kbps`;
  }

  function toast(message, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('toastContainer').appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s';
      setTimeout(() => el.remove(), 260);
    }, 4500);
  }

  // Health check
  async function checkHealth() {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      const pill = $('engineStatusPill');
      const txt = $('engineStatusText');
      if (data.ffmpeg && data.ffmpeg.available) {
        pill.classList.add('ready');
        const shortVer = String(data.ffmpeg.version || '').split('-')[0];
        txt.textContent = `FFmpeg ${shortVer} • Pronto`;
      } else {
        pill.classList.add('error');
        txt.textContent = 'FFmpeg não detectado';
        toast('FFmpeg não foi encontrado no sistema. Instale o FFmpeg para comprimir vídeos.', 'error');
      }
    } catch (_) {
      $('engineStatusPill').classList.add('error');
      $('engineStatusText').textContent = 'Servidor offline';
    }
  }

  // Load existing history
  async function loadHistory() {
    try {
      const res = await fetch('/api/jobs');
      const data = await res.json();
      state.history = (data.jobs || []).filter((j) => j.status === 'completed');
      renderHistory();
    } catch (_) {}
  }

  // Upload handling
  const dropzone = $('dropzone');
  const fileInput = $('fileInput');

  $('browseBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  dropzone.addEventListener('click', () => {
    if (!$('dropzoneUploading').classList.contains('hidden')) return;
    fileInput.click();
  });

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('dragover');
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file);
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) uploadFile(file);
    fileInput.value = '';
  });

  function setUploadingUI(uploading, fileName = '') {
    $('dropzoneIdle').classList.toggle('hidden', uploading);
    $('dropzoneUploading').classList.toggle('hidden', !uploading);
    if (uploading) {
      $('uploadFileName').textContent = `Enviando "${fileName}"...`;
      $('uploadProgressFill').style.width = '0%';
      $('uploadPercent').textContent = '0%';
      $('uploadBytesText').textContent = 'Iniciando transferência...';
    }
  }

  function uploadFile(file) {
    setUploadingUI(true, file.name);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload', true);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        const pct = Math.min(99, Math.round((e.loaded / e.total) * 100));
        $('uploadProgressFill').style.width = `${pct}%`;
        $('uploadPercent').textContent = `${pct}%`;
        $('uploadBytesText').textContent = `${formatBytes(e.loaded)} de ${formatBytes(e.total)}`;
        if (e.loaded >= e.total) {
          $('uploadFileName').textContent = 'Analisando metadados do vídeo com FFprobe...';
        }
      }
    };

    xhr.onload = () => {
      setUploadingUI(false);
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch (_) {}

      if (xhr.status >= 200 && xhr.status < 300 && data.uploadId) {
        state.upload = data;
        setupConfigureView();
        showView('configure');
        toast('Vídeo carregado e analisado com sucesso!', 'success');
      } else {
        toast(data.error || 'Erro ao enviar o vídeo.', 'error');
      }
    };

    xhr.onerror = () => {
      setUploadingUI(false);
      toast('Falha de conexão ao enviar o arquivo.', 'error');
    };

    xhr.send(file);
  }

  // Configure view setup
  function setupConfigureView() {
    const { uploadId, originalName, meta } = state.upload;

    $('configFileNameDisplay').textContent = originalName;
    $('sourceVideoPlayer').src = `/api/uploads/${uploadId}/stream`;
    $('origSizeBadge').textContent = formatBytes(meta.sizeBytes);
    $('metaDuration').textContent = formatDuration(meta.duration);
    $('metaResolution').textContent = `${meta.width} × ${meta.height}`;
    $('metaFps').textContent = `${meta.fps} fps`;
    $('metaBitrate').textContent = formatBitrate(meta.totalBitrate);
    $('metaCodec').textContent = (meta.videoCodec || '--').toUpperCase();
    $('metaAudio').textContent = meta.hasAudio
      ? `${(meta.audioCodec || 'audio').toUpperCase()} (${Math.round((meta.audioBitrate || 0) / 1000)}k)`
      : 'Sem áudio';

    // Default target: 20% of original (80% reduction, matching the 100MB -> 20MB principle!)
    const origMB = meta.sizeBytes / BYTES_PER_MB;
    const minSlider = Math.max(0.2, Number((origMB * 0.04).toFixed(2)));
    const maxSlider = Math.max(minSlider + 0.5, Number((origMB * 0.95).toFixed(2)));
    const defaultTarget = Number(Math.max(minSlider, Math.min(maxSlider, origMB * 0.20)).toFixed(origMB < 5 ? 2 : 1));

    state.targetMB = defaultTarget;
    state.reductionPercent = 80;

    const slider = $('targetMbSlider');
    slider.min = String(minSlider);
    slider.max = String(maxSlider);
    slider.step = origMB < 5 ? '0.05' : origMB < 30 ? '0.1' : '0.5';
    slider.value = String(defaultTarget);

    $('targetMbInput').step = slider.step;
    $('targetMbInput').value = String(defaultTarget);
    $('sliderMinLabel').textContent = `${minSlider} MB`;
    $('sliderMidLabel').textContent = `${((minSlider + maxSlider) / 2).toFixed(1)} MB`;
    $('sliderMaxLabel').textContent = `${maxSlider} MB`;
    $('origCompareText').textContent = formatBytes(meta.sizeBytes);

    // Visually mute fixed MB presets larger than original video
    document.querySelectorAll('#targetPresets .preset-pill[data-preset-mb]').forEach((btn) => {
      const presetMb = Number(btn.dataset.presetMb);
      btn.classList.toggle('muted', presetMb >= origMB);
    });

    updateTargetDisplay();
    updatePercentageDisplay();
    requestEstimate();
  }

  function updateTargetDisplay() {
    if (!state.upload) return;
    const origMB = state.upload.meta.sizeBytes / BYTES_PER_MB;
    const target = Number(state.targetMB) || 0;
    const redPct = origMB > 0 ? Math.round(((origMB - target) / origMB) * 100) : 0;

    $('targetCompareText').textContent = `${target.toFixed(target < 5 ? 2 : 1)} MB`;
    const pill = $('targetSavingsPill');
    if (redPct > 0) {
      pill.textContent = `-${redPct}%`;
      pill.style.background = 'var(--emerald-soft)';
      pill.style.color = 'var(--emerald-bright)';
    } else {
      pill.textContent = `+${Math.abs(redPct)}%`;
      pill.style.background = 'var(--amber-soft)';
      pill.style.color = 'var(--amber)';
    }

    updateCompressButtonLabel();
  }

  function updatePercentageDisplay() {
    if (!state.upload) return;
    const origMB = state.upload.meta.sizeBytes / BYTES_PER_MB;
    const targetMB = origMB * ((100 - state.reductionPercent) / 100);
    $('reductionPctDisplay').textContent = `-${state.reductionPercent}%`;
    $('pctTargetMbText').textContent = `${targetMB.toFixed(targetMB < 5 ? 2 : 1)} MB`;
    updateCompressButtonLabel();
  }

  function updateCompressButtonLabel() {
    const label = $('compressBtnLabel');
    if (!state.upload) return;
    if (state.mode === 'target_size') {
      const val = Number(state.targetMB) || 0;
      label.textContent = `Comprimir Vídeo para ${val.toFixed(val < 5 ? 2 : 1)} MB`;
    } else if (state.mode === 'percentage') {
      const origMB = state.upload.meta.sizeBytes / BYTES_PER_MB;
      const targetMB = origMB * ((100 - state.reductionPercent) / 100);
      label.textContent = `Reduzir ${state.reductionPercent}% (~${targetMB.toFixed(targetMB < 5 ? 2 : 1)} MB)`;
    } else {
      label.textContent = `Comprimir com Qualidade CRF ${state.crf}`;
    }
  }

  function getCurrentOptions() {
    const opts = {
      mode: state.mode,
      codec: state.codec,
      resolution: state.resolution,
      preset: state.preset,
      audioMode: state.audioMode,
    };
    if (state.mode === 'target_size') {
      opts.targetMB = Number(state.targetMB);
    } else if (state.mode === 'percentage') {
      opts.reductionPercent = Number(state.reductionPercent);
    } else {
      opts.crf = Number(state.crf);
    }
    return opts;
  }

  let estimateTimer = null;
  function requestEstimate() {
    if (!state.upload) return;
    clearTimeout(estimateTimer);
    estimateTimer = setTimeout(async () => {
      try {
        const res = await fetch('/api/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId: state.upload.uploadId,
            options: getCurrentOptions(),
          }),
        });
        const data = await res.json();
        const alertEl = $('estimateAlert');

        if (!res.ok) {
          state.estimateValid = false;
          $('startCompressBtn').disabled = true;
          $('estQualityBadge').textContent = 'Inválido';
          $('estQualityBadge').className = 'quality-badge extrema';
          alertEl.textContent = data.error || 'Parâmetros inválidos.';
          alertEl.className = 'estimate-alert error';
          return;
        }

        const plan = data.plan;
        state.lastPlan = plan;
        state.estimateValid = true;
        $('startCompressBtn').disabled = false;

        $('estVideoBitrate').textContent = plan.twoPass ? `${plan.videoKbps} kbps` : `CRF ${plan.crf}`;
        $('estAudioBitrate').textContent = plan.muteAudio ? 'Mudo' : `${plan.audioKbps} kbps`;
        const origW = state.upload.meta.width;
        const origH = state.upload.meta.height;
        const scaled = plan.targetWidth !== origW || plan.targetHeight !== origH;
        $('estResolution').textContent = scaled
          ? `${plan.targetWidth}×${plan.targetHeight} (auto)`
          : `${plan.targetWidth}×${plan.targetHeight}`;
        $('estMethod').textContent = plan.twoPass ? '2-Pass Preciso' : '1-Pass CRF';

        const qBadge = $('estQualityBadge');
        qBadge.textContent = plan.qualityRating;
        qBadge.className = `quality-badge ${plan.qualityRating.toLowerCase()}`;

        if (plan.warnings && plan.warnings.length > 0) {
          alertEl.textContent = plan.warnings.join(' ');
          alertEl.className = 'estimate-alert warn';
        } else {
          alertEl.className = 'estimate-alert hidden';
        }
      } catch (_) {}
    }, 90);
  }

  // Mode tab switching
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.mode;
      state.mode = mode;

      document.querySelectorAll('.mode-tab').forEach((t) => {
        const isActive = t.dataset.mode === mode;
        t.classList.toggle('active', isActive);
        t.setAttribute('aria-selected', String(isActive));
      });

      $('panelTargetSize').classList.toggle('hidden', mode !== 'target_size');
      $('panelPercentage').classList.toggle('hidden', mode !== 'percentage');
      $('panelCrf').classList.toggle('hidden', mode !== 'crf');

      updateCompressButtonLabel();
      requestEstimate();
    });
  });

  // Target MB slider & input
  $('targetMbSlider').addEventListener('input', (e) => {
    state.targetMB = Number(e.target.value);
    $('targetMbInput').value = e.target.value;
    clearActivePresets('#targetPresets');
    updateTargetDisplay();
    requestEstimate();
  });

  $('targetMbInput').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (Number.isFinite(val) && val > 0) {
      state.targetMB = val;
      const slider = $('targetMbSlider');
      slider.value = String(Math.min(Number(slider.max), Math.max(Number(slider.min), val)));
      clearActivePresets('#targetPresets');
      updateTargetDisplay();
      requestEstimate();
    }
  });

  function clearActivePresets(selector) {
    document.querySelectorAll(`${selector} .preset-pill`).forEach((b) => b.classList.remove('active'));
  }

  // Target MB presets
  document.querySelectorAll('#targetPresets .preset-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.upload) return;
      const origMB = state.upload.meta.sizeBytes / BYTES_PER_MB;
      let nextMB;
      if (btn.dataset.presetRatio) {
        nextMB = Number((origMB * Number(btn.dataset.presetRatio)).toFixed(origMB < 5 ? 2 : 1));
      } else {
        nextMB = Number(btn.dataset.presetMb);
      }
      state.targetMB = Math.max(0.2, nextMB);
      $('targetMbInput').value = String(state.targetMB);
      const slider = $('targetMbSlider');
      slider.value = String(Math.min(Number(slider.max), Math.max(Number(slider.min), state.targetMB)));
      clearActivePresets('#targetPresets');
      btn.classList.add('active');
      updateTargetDisplay();
      requestEstimate();
    });
  });

  // Percentage slider & presets
  $('reductionSlider').addEventListener('input', (e) => {
    state.reductionPercent = Number(e.target.value);
    document.querySelectorAll('#panelPercentage .preset-pill').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.pct) === state.reductionPercent);
    });
    updatePercentageDisplay();
    requestEstimate();
  });

  document.querySelectorAll('#panelPercentage .preset-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reductionPercent = Number(btn.dataset.pct);
      $('reductionSlider').value = String(state.reductionPercent);
      document.querySelectorAll('#panelPercentage .preset-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      updatePercentageDisplay();
      requestEstimate();
    });
  });

  // CRF cards & slider
  document.querySelectorAll('.crf-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.crf = Number(card.dataset.crf);
      $('crfSlider').value = String(state.crf);
      $('crfValueLabel').textContent = `CRF ${state.crf}`;
      document.querySelectorAll('.crf-card').forEach((c) => c.classList.toggle('active', c === card));
      updateCompressButtonLabel();
      requestEstimate();
    });
  });

  $('crfSlider').addEventListener('input', (e) => {
    state.crf = Number(e.target.value);
    $('crfValueLabel').textContent = `CRF ${state.crf}`;
    document.querySelectorAll('.crf-card').forEach((c) => {
      c.classList.toggle('active', Number(c.dataset.crf) === state.crf);
    });
    updateCompressButtonLabel();
    requestEstimate();
  });

  // Advanced selects
  $('optCodec').addEventListener('change', (e) => { state.codec = e.target.value; requestEstimate(); });
  $('optResolution').addEventListener('change', (e) => { state.resolution = e.target.value; requestEstimate(); });
  $('optPreset').addEventListener('change', (e) => { state.preset = e.target.value; requestEstimate(); });
  $('optAudio').addEventListener('change', (e) => { state.audioMode = e.target.value; requestEstimate(); });

  // Change video button
  $('changeFileBtn').addEventListener('click', () => {
    $('sourceVideoPlayer').pause();
    $('sourceVideoPlayer').removeAttribute('src');
    showView('upload');
  });

  // Start compression
  $('startCompressBtn').addEventListener('click', async () => {
    if (!state.upload || !state.estimateValid) return;

    $('sourceVideoPlayer').pause();
    $('startCompressBtn').disabled = true;

    try {
      const res = await fetch('/api/compress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId: state.upload.uploadId,
          options: getCurrentOptions(),
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        $('startCompressBtn').disabled = false;
        toast(data.error || 'Não foi possível iniciar a compressão.', 'error');
        return;
      }

      state.activeJobId = data.jobId;
      setupProgressView(data.job);
      showView('progress');
      subscribeToJob(data.jobId);
    } catch (_) {
      $('startCompressBtn').disabled = false;
      toast('Erro de comunicação com o servidor.', 'error');
    }
  });

  function setupProgressView(job) {
    $('progFileName').textContent = job.originalName;
    const plan = job.plan;
    if (plan.twoPass) {
      $('progTargetSummary').textContent =
        `${formatBytes(state.upload.meta.sizeBytes)} → alvo ≤ ${plan.targetMB} MB (${plan.targetWidth}×${plan.targetHeight} • ${plan.codec})`;
      $('telBitrate').textContent = `${plan.videoKbps} kbps`;
      $('phaseSteps').classList.remove('hidden');
    } else {
      $('progTargetSummary').textContent = `Modo Qualidade CRF ${plan.crf} (${plan.targetWidth}×${plan.targetHeight} • ${plan.codec})`;
      $('telBitrate').textContent = `CRF ${plan.crf}`;
      $('phaseSteps').classList.add('hidden');
    }

    updateProgressUI({
      phase: 'pass1',
      phaseLabel: 'Iniciando análise do vídeo...',
      percent: 1,
      speed: 0,
      elapsedSec: 0,
      etaSec: null,
    });
  }

  function updateProgressUI(p) {
    const pct = Math.min(100, Math.max(0, Number(p.percent) || 0));
    $('progPercentText').textContent = `${pct}%`;
    $('progBarFill').style.width = `${pct}%`;
    $('progPhaseLabel').textContent = p.phaseLabel || 'Processando...';
    $('telSpeed').textContent = p.speed > 0 ? `${p.speed.toFixed(2)}x` : '...';
    $('telElapsed').textContent = formatDuration(p.elapsedSec || 0);
    $('telEta').textContent =
      p.etaSec !== null && Number.isFinite(p.etaSec) && p.etaSec > 0
        ? `~${formatDuration(p.etaSec)}`
        : pct >= 99 ? 'Finalizando...' : 'Calculando...';

    const s1 = $('stepPass1');
    const s2 = $('stepPass2');
    const s3 = $('stepDone');
    [s1, s2, s3].forEach((el) => el.classList.remove('active', 'done'));

    if (p.phase === 'pass1' || p.phase === 'starting') {
      s1.classList.add('active');
    } else if (p.phase === 'pass2') {
      s1.classList.add('done');
      s2.classList.add('active');
    } else if (p.phase === 'done') {
      s1.classList.add('done');
      s2.classList.add('done');
      s3.classList.add('done');
    }
  }

  function subscribeToJob(jobId) {
    if (state.activeEventSource) {
      state.activeEventSource.close();
      state.activeEventSource = null;
    }

    const es = new EventSource(`/api/jobs/${jobId}/events`);
    state.activeEventSource = es;

    es.addEventListener('progress', (e) => {
      try {
        updateProgressUI(JSON.parse(e.data));
      } catch (_) {}
    });

    es.addEventListener('done', (e) => {
      es.close();
      state.activeEventSource = null;
      state.activeJobId = null;
      $('startCompressBtn').disabled = false;

      const job = JSON.parse(e.data);
      state.currentResultJob = job;
      upsertHistory(job);
      renderResultView(job);
      showView('result');
      toast(`Compressão concluída! Tamanho final: ${formatBytes(job.result.output.sizeBytes)}`, 'success');
    });

    es.addEventListener('cancelled', () => {
      es.close();
      state.activeEventSource = null;
      state.activeJobId = null;
      $('startCompressBtn').disabled = false;
      toast('Compressão cancelada.', 'info');
      showView(state.upload ? 'configure' : 'upload');
    });

    es.addEventListener('error_event', (e) => {
      es.close();
      state.activeEventSource = null;
      state.activeJobId = null;
      $('startCompressBtn').disabled = false;
      let msg = 'Erro ao comprimir o vídeo.';
      try {
        const job = JSON.parse(e.data);
        if (job.error) msg = job.error;
      } catch (_) {}
      toast(msg, 'error');
      showView(state.upload ? 'configure' : 'upload');
    });

    es.onerror = async () => {
      // Fallback check in case stream dropped right as job completed
      if (!state.activeJobId) return;
      try {
        const r = await fetch(`/api/jobs/${jobId}`);
        if (!r.ok) return;
        const { job } = await r.json();
        if (job.status === 'completed') {
          es.close();
          state.activeEventSource = null;
          state.activeJobId = null;
          $('startCompressBtn').disabled = false;
          state.currentResultJob = job;
          upsertHistory(job);
          renderResultView(job);
          showView('result');
        }
      } catch (_) {}
    };
  }

  // Cancel button
  $('cancelJobBtn').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    $('cancelJobBtn').disabled = true;
    try {
      await fetch(`/api/jobs/${state.activeJobId}/cancel`, { method: 'POST' });
    } catch (_) {}
    setTimeout(() => { $('cancelJobBtn').disabled = false; }, 1000);
  });

  // Result view rendering
  function renderResultView(job) {
    const { input, output, plan, savedBytes, reductionPercent, withinTarget, processingSec } = job.result;

    $('resFileName').textContent = job.downloadName || job.originalName;

    const targetBadge = $('resTargetCheckBadge');
    if (plan.targetMB) {
      targetBadge.classList.remove('hidden');
      targetBadge.textContent = withinTarget
        ? `✓ Dentro do limite de ${plan.targetMB} MB`
        : `Alvo: ${plan.targetMB} MB`;
    } else {
      targetBadge.classList.add('hidden');
    }

    $('resReductionPct').textContent = reductionPercent >= 0 ? `-${reductionPercent}%` : `+${Math.abs(reductionPercent)}%`;
    $('resSavedMb').textContent = savedBytes > 0
      ? `${formatBytes(savedBytes)} economizados`
      : 'Sem redução de tamanho';

    $('resOrigSizeText').textContent = formatBytes(input.sizeBytes);
    $('resFinalSizeText').textContent = formatBytes(output.sizeBytes);

    const ratioPct = input.sizeBytes > 0 ? Math.min(100, Math.max(3, (output.sizeBytes / input.sizeBytes) * 100)) : 50;
    $('resFinalBarFill').style.width = `${ratioPct.toFixed(1)}%`;

    $('downloadBtn').href = `/api/jobs/${job.id}/download`;
    $('downloadBtn').setAttribute('download', job.downloadName || 'video_comprimido.mp4');

    // Video previews
    $('paneCompSize').textContent = formatBytes(output.sizeBytes);
    $('paneOrigSize').textContent = formatBytes(input.sizeBytes);
    $('resultVideoCompressed').src = `/api/jobs/${job.id}/stream`;
    $('resultVideoOriginal').src = `/api/uploads/${job.uploadId}/stream`;

    // Reset compare mode to compressed
    setCompareMode('compressed');

    // Technical table
    $('tblOrigSize').textContent = formatBytes(input.sizeBytes);
    $('tblCompSize').textContent = formatBytes(output.sizeBytes);
    $('tblOrigRes').textContent = `${input.width} × ${input.height}`;
    $('tblCompRes').textContent = `${output.width} × ${output.height}`;
    $('tblOrigBitrate').textContent = formatBitrate(input.totalBitrate);
    $('tblCompBitrate').textContent = formatBitrate(output.totalBitrate);
    $('tblOrigCodec').textContent = (input.videoCodec || '--').toUpperCase();
    $('tblCompCodec').textContent = (output.videoCodec || '--').toUpperCase();
    $('tblOrigFps').textContent = `${input.fps} fps`;
    $('tblCompFps').textContent = `${output.fps} fps`;
    $('tblOrigAudio').textContent = input.hasAudio ? `${Math.round((input.audioBitrate || 0) / 1000)} kbps` : 'Mudo';
    $('tblCompAudio').textContent = output.hasAudio ? `${Math.round((output.audioBitrate || 0) / 1000)} kbps` : 'Mudo';
    $('tblProcTime').textContent = `${processingSec.toFixed(1)}s`;
  }

  function setCompareMode(mode) {
    document.querySelectorAll('.cmp-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.cmp === mode);
    });
    const stage = $('compareStage');
    const pComp = $('paneCompressed');
    const pOrig = $('paneOriginal');
    const syncBar = $('syncBar');

    $('resultVideoCompressed').pause();
    $('resultVideoOriginal').pause();

    if (mode === 'compressed') {
      stage.className = 'compare-stage single';
      pComp.classList.remove('hidden');
      pOrig.classList.add('hidden');
      syncBar.classList.add('hidden');
    } else if (mode === 'original') {
      stage.className = 'compare-stage single';
      pComp.classList.add('hidden');
      pOrig.classList.remove('hidden');
      syncBar.classList.add('hidden');
    } else {
      stage.className = 'compare-stage side';
      pComp.classList.remove('hidden');
      pOrig.classList.remove('hidden');
      syncBar.classList.remove('hidden');
    }
  }

  document.querySelectorAll('.cmp-tab').forEach((tab) => {
    tab.addEventListener('click', () => setCompareMode(tab.dataset.cmp));
  });

  $('syncPlayBtn').addEventListener('click', () => {
    const v1 = $('resultVideoCompressed');
    const v2 = $('resultVideoOriginal');
    if (v1.paused) {
      v2.currentTime = v1.currentTime;
      v2.muted = true; // Avoid double audio echo when playing side by side
      v1.play().catch(() => {});
      v2.play().catch(() => {});
      $('syncPlayBtn').textContent = '⏸ Pausar Ambos';
    } else {
      v1.pause();
      v2.pause();
      $('syncPlayBtn').textContent = '▶ Reproduzir Sincronizado';
    }
  });

  $('syncRestartBtn').addEventListener('click', () => {
    const v1 = $('resultVideoCompressed');
    const v2 = $('resultVideoOriginal');
    v1.currentTime = 0;
    v2.currentTime = 0;
  });

  $('recompressBtn').addEventListener('click', () => {
    $('resultVideoCompressed').pause();
    $('resultVideoOriginal').pause();
    if (state.upload) {
      showView('configure');
      requestEstimate();
    } else {
      showView('upload');
    }
  });

  $('newVideoBtn').addEventListener('click', () => {
    $('resultVideoCompressed').pause();
    $('resultVideoOriginal').pause();
    state.upload = null;
    showView('upload');
  });

  // History management
  function upsertHistory(job) {
    const idx = state.history.findIndex((j) => j.id === job.id);
    if (idx >= 0) state.history[idx] = job;
    else state.history.unshift(job);
    renderHistory();
  }

  function renderHistory() {
    const section = $('historySection');
    const list = $('historyList');
    if (state.history.length === 0) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    $('historyCount').textContent = `${state.history.length} ${state.history.length === 1 ? 'vídeo' : 'vídeos'}`;
    list.innerHTML = '';

    for (const job of state.history) {
      if (!job.result) continue;
      const item = document.createElement('div');
      item.className = 'history-item';

      const info = document.createElement('div');
      info.className = 'history-info';

      const name = document.createElement('div');
      name.className = 'history-name';
      name.textContent = job.downloadName || job.originalName;

      const meta = document.createElement('div');
      meta.className = 'history-meta';
      meta.textContent = `${formatBytes(job.result.input.sizeBytes)} → ${formatBytes(job.result.output.sizeBytes)} (-${job.result.reductionPercent}%) • ${job.result.output.width}×${job.result.output.height} • ${job.result.processingSec}s`;

      info.appendChild(name);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'history-actions';

      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'btn btn-sm btn-ghost';
      viewBtn.textContent = 'Ver';
      viewBtn.addEventListener('click', () => {
        state.currentResultJob = job;
        renderResultView(job);
        showView('result');
      });

      const dl = document.createElement('a');
      dl.className = 'btn btn-sm btn-secondary';
      dl.href = `/api/jobs/${job.id}/download`;
      dl.setAttribute('download', job.downloadName || 'video_comprimido.mp4');
      dl.textContent = 'Baixar';

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-sm btn-ghost';
      delBtn.textContent = '✕';
      delBtn.title = 'Remover do histórico e liberar espaço';
      delBtn.addEventListener('click', async () => {
        try {
          await fetch(`/api/jobs/${job.id}`, { method: 'DELETE' });
          state.history = state.history.filter((h) => h.id !== job.id);
          renderHistory();
          toast('Arquivo removido.', 'info');
        } catch (_) {}
      });

      actions.appendChild(viewBtn);
      actions.appendChild(dl);
      actions.appendChild(delBtn);

      item.appendChild(info);
      item.appendChild(actions);
      list.appendChild(item);
    }
  }

  // Boot
  checkHealth();
  loadHistory();
})();
