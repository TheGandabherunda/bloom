/* eslint-disable no-empty */
export class CustomAudioPlayer {
  constructor() {
    // ─── Single Audio element (plays to speakers AND feeds the analyser) ───
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.crossOrigin = 'anonymous'; // Required for MediaElementSource CORS

    // ─── WebAudio: single MediaElementSource → split to speakers + analyser ───
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new AudioCtx({ latencyHint: 'playback' });

    // Lower fftSize: 256 gives 128 bins — more than enough for 48 visualizer bars
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;
    this.analyser.smoothingTimeConstant = 0.8;
    this.frequencyDataArray = new Uint8Array(this.analyser.frequencyBinCount);

    this.sourceNode = this.audioContext.createMediaElementSource(this.audio);

    this.muteGain = this.audioContext.createGain();
    this.muteGain.gain.value = 0;

    // ─── Sound Engine / DSP Chain ───
    this.headroomGain = this.audioContext.createGain();
    this.headroomGain.gain.value = 1;

    // 10-Band Parametric EQ Pool (Dynamically Reconfigured per Profile)
    this.eqBands = Array.from({ length: 10 }).map(() => {
      const filter = this.audioContext.createBiquadFilter();
      filter.type = 'peaking';
      filter.frequency.value = 1000;
      filter.gain.value = 0;
      filter.Q.value = 1.0;
      return filter;
    });

    this.compressor = this.audioContext.createDynamicsCompressor();
    this.compressor.threshold.value = -24;
    this.compressor.knee.value = 30;
    this.compressor.ratio.value = 1;
    this.compressor.attack.value = 0.03;
    this.compressor.release.value = 0.1;

    this.finalGain = this.audioContext.createGain();
    this.finalGain.gain.value = 1;

    // Connect DSP Chain
    this.sourceNode.connect(this.headroomGain);

    let currentLastNode = this.headroomGain;
    for (const filter of this.eqBands) {
      currentLastNode.connect(filter);
      currentLastNode = filter;
    }

    currentLastNode.connect(this.compressor);
    this.compressor.connect(this.finalGain);
    this.finalGain.connect(this.audioContext.destination);

    // Connect to Visualizer
    this.finalGain.connect(this.analyser);
    this.analyser.connect(this.muteGain);
    this.muteGain.connect(this.audioContext.destination);

    this.volume = 1;
    this.isPlaying = false;
    this.isAborted = false;
    this._isTransitioning = false;
    this._cleanupActiveLoad = null;
    this.activeLoadId = null;
    this.rejectActiveLoad = null;
    this.currentObjectUrl = null;
    this._notiBuffer = null;
    this._corsWarned = false;

    // Centralized Visualizer & Time Engines
    this.visualizers = [];
    this.visualizerFrameId = null;
    this.timeListeners = [];

    // Callbacks
    this.onDurationChange = null;
    this.onError = null;
    this.onEnded = null;
    this.onBuffering = null;
    this.onPlayStateChange = null;

    this._bindAudioEvents();
  }

  _bindAudioEvents() {
    this.audio.addEventListener('timeupdate', () => {
      if (this.isPlaying && this.audioContext && this.audioContext.state !== 'running') {
        this.audioContext.resume().catch(() => {});
      }
      for (const callback of [...this.timeListeners]) {
        try {
          callback(this.audio.currentTime);
        } catch (e) {}
      }
    });

    this.audio.addEventListener('durationchange', () => {
      if (this.onDurationChange && !isNaN(this.audio.duration)) {
        this.onDurationChange(this.audio.duration);
      }
    });

    this.audio.addEventListener('ended', () => {
      this._isTransitioning = false;
      this.isPlaying = false;
      this._stopVisualizerLoop();
      if (this.onEnded) this.onEnded();
    });

    this.audio.addEventListener('error', () => {
      // Ignore errors triggered while resetting src in stop()/destroy() or superseded loads
      if (this.isAborted || !this.audio.getAttribute('src')) return;
      const error = this.audio.error;
      const msg = error ? `Error ${error.code}: ${error.message || 'Audio stream error'}` : 'Unknown audio error';
      console.error('[AudioPlayer] Native error:', msg);
      // Only fire onError if not already handled by an active load() promise
      if (!this.rejectActiveLoad && this.onError) {
        this._isTransitioning = false;
        this.onError(new Error(msg));
      }
    });

    this.audio.addEventListener('waiting', () => {
      if (this.onBuffering) this.onBuffering(true);
    });

    this.audio.addEventListener('playing', () => {
      this._isTransitioning = false;
      if (this.onBuffering) this.onBuffering(false);
    });

    this.audio.addEventListener('play', () => {
      this._isTransitioning = false;
      this.isPlaying = true;
      if (this.onPlayStateChange) this.onPlayStateChange(true);
      this.resumeContext();
      this._startVisualizerLoop();
    });

    this.audio.addEventListener('pause', () => {
      this.isPlaying = false;
      this._stopVisualizerLoop();
      // Do not falsely report a pause state while swapping track src during autoPlay transition
      if (this._isTransitioning) return;
      if (this.onPlayStateChange) this.onPlayStateChange(false);
    });
  }

  resumeContext() {
    if (this.audioContext && this.audioContext.state !== 'running' && this.audioContext.state !== 'closed') {
      return this.audioContext.resume().catch(() => {});
    }
    return Promise.resolve();
  }

  isContextSuspended() {
    return Boolean(this.audioContext && this.audioContext.state !== 'running' && this.audioContext.state !== 'closed');
  }

  addVisualizer(callback) {
    if (!this.visualizers.includes(callback)) {
      this.visualizers.push(callback);
      this._startVisualizerLoop();
    }
  }

  removeVisualizer(callback) {
    this.visualizers = this.visualizers.filter(cb => cb !== callback);
    if (this.visualizers.length === 0) this._stopVisualizerLoop();
  }

  addTimeListener(callback) {
    if (!this.timeListeners.includes(callback)) {
      this.timeListeners.push(callback);
    }
  }

  removeTimeListener(callback) {
    this.timeListeners = this.timeListeners.filter(cb => cb !== callback);
  }

  _startVisualizerLoop() {
    if (this.visualizerFrameId || !this.isPlaying || this.visualizers.length === 0) return;

    const fps = 30;
    const frameInterval = 1000 / fps;
    this.visualizerLastTime = performance.now();

    const loop = (time) => {
      this.visualizerFrameId = requestAnimationFrame(loop);
      if (!time) time = performance.now();

      const elapsed = time - this.visualizerLastTime;
      if (elapsed < frameInterval) return;
      this.visualizerLastTime = time - (elapsed % frameInterval);

      if (!this.analyser) return;
      this.analyser.getByteFrequencyData(this.frequencyDataArray);

      for (const callback of [...this.visualizers]) {
        try {
          callback(this.frequencyDataArray);
        } catch (e) {}
      }
    };
    this.visualizerFrameId = requestAnimationFrame(loop);
  }

  _stopVisualizerLoop() {
    if (this.visualizerFrameId) {
      cancelAnimationFrame(this.visualizerFrameId);
      this.visualizerFrameId = null;
    }
  }

  getFrequencyData() {
    if (!this.analyser) return new Uint8Array(0);
    this.analyser.getByteFrequencyData(this.frequencyDataArray);

    if (this.isPlaying && this.audioContext.state === 'running') {
      let isDead = true;
      for (let i = 0; i < 20; i++) {
        if (this.frequencyDataArray[i] > 0) {
          isDead = false;
          break;
        }
      }
      if (isDead && !this._corsWarned) {
        console.error("[DEBUG-AUDIO] Web Audio Engine receiving all zeros (possible CORS bypass on stream URL).");
        this._corsWarned = true;
      } else if (!isDead && this._corsWarned) {
        this._corsWarned = false;
      }
    }

    return this.frequencyDataArray;
  }

  setSoundEngineMode(mode) {
    this.soundMode = mode;
    const now = this.audioContext.currentTime;
    const rampEnd = now + 0.04;

    const setVal = (param, val) => {
      try {
        param.cancelScheduledValues(now);
        param.setValueAtTime(param.value, now);
        param.linearRampToValueAtTime(val, rampEnd);
      } catch (e) {
        param.value = val;
      }
    };

    const applyBands = (config) => {
      this.eqBands.forEach((band, i) => {
        if (i < config.length) {
          band.type = config[i].type;
          setVal(band.frequency, config[i].f);
          setVal(band.gain, config[i].gain);
          setVal(band.Q, config[i].Q);
        } else {
          band.type = 'peaking';
          setVal(band.frequency, 1000);
          setVal(band.gain, 0);
          setVal(band.Q, 1.0);
        }
      });
    };

    switch (mode) {
      case 'off':
        setVal(this.headroomGain.gain, 1.0);
        applyBands([]);
        setVal(this.compressor.threshold, -24);
        setVal(this.compressor.ratio, 1.0);
        setVal(this.compressor.attack, 0.03);
        setVal(this.compressor.release, 0.1);
        break;

      case 'natural':
        setVal(this.headroomGain.gain, 0.708); // -3.0 dB
        applyBands([
          { type: 'lowshelf', f: 105, gain: 1.5, Q: 0.71 },
          { type: 'peaking', f: 2000, gain: 1.0, Q: 1.41 },
          { type: 'highshelf', f: 10000, gain: 1.5, Q: 0.71 },
        ]);
        setVal(this.compressor.threshold, -24);
        setVal(this.compressor.ratio, 1.0);
        setVal(this.compressor.attack, 0.03);
        setVal(this.compressor.release, 0.1);
        break;

      case 'enhanced':
        setVal(this.headroomGain.gain, 0.543); // -5.3 dB
        applyBands([
          { type: 'peaking', f: 63, gain: -3.8, Q: 0.70 },
          { type: 'lowshelf', f: 105, gain: 5.5, Q: 0.67 },
          { type: 'peaking', f: 160, gain: -2.6, Q: 0.80 },
          { type: 'peaking', f: 680, gain: 3.5, Q: 0.70 },
          { type: 'peaking', f: 1170, gain: -2.1, Q: 1.20 },
          { type: 'peaking', f: 2000, gain: 1.0, Q: 1.00 },
          { type: 'peaking', f: 2900, gain: -1.5, Q: 3.00 },
          { type: 'peaking', f: 5950, gain: -6.4, Q: 3.50 },
          { type: 'peaking', f: 8300, gain: -6.5, Q: 7.00 },
          { type: 'highshelf', f: 11000, gain: -6.0, Q: 0.67 },
        ]);
        setVal(this.compressor.threshold, -24);
        setVal(this.compressor.ratio, 1.0);
        setVal(this.compressor.attack, 0.03);
        setVal(this.compressor.release, 0.1);
        break;

      case 'bassboosted':
        setVal(this.headroomGain.gain, 0.282); // -11.0 dB headroom to prevent clipping
        applyBands([
          { type: 'lowshelf', f: 45, gain: 8.5, Q: 0.9 },
          { type: 'lowshelf', f: 90, gain: 4.5, Q: 0.9 },
        ]);
        setVal(this.compressor.threshold, -6);
        setVal(this.compressor.ratio, 6.0);
        setVal(this.compressor.attack, 0.01);
        setVal(this.compressor.release, 0.08);
        break;

      default:
        break;
    }
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.audio) {
      this.audio.volume = this.volume;
    }
  }

  getCurrentTime() {
    return this.audio ? this.audio.currentTime : 0;
  }

  _abortPendingLoad() {
    if (this._cleanupActiveLoad) {
      try { this._cleanupActiveLoad(); } catch (e) {}
      this._cleanupActiveLoad = null;
    }
    if (this.rejectActiveLoad) {
      const abortErr = new Error('Load aborted by a new load call');
      abortErr.name = 'AbortError';
      const rejectFn = this.rejectActiveLoad;
      this.rejectActiveLoad = null;
      rejectFn(abortErr);
    }
  }

  load(manifestUrl, autoPlay = false, startTime = 0) {
    this.isAborted = false;

    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }

    // Properly tear down any prior load's listeners & timers BEFORE starting the new load
    this._abortPendingLoad();

    const currentLoadId = Symbol();
    this.activeLoadId = currentLoadId;
    this._isTransitioning = Boolean(autoPlay);

    return new Promise((resolve, reject) => {
      this.rejectActiveLoad = reject;

      let timeoutId = null;
      const shouldMuteDuringSeek = Boolean(autoPlay && startTime > 0.5);
      if (shouldMuteDuringSeek) {
        this.audio.muted = true;
      } else {
        this.audio.muted = false;
      }

      const restoreMute = () => {
        if (this.audio) {
          this.audio.muted = false;
        }
      };

      const cleanup = () => {
        clearTimeout(timeoutId);
        this.audio.removeEventListener('loadedmetadata', onLoadedMetadata);
        this.audio.removeEventListener('canplay', onCanPlay);
        this.audio.removeEventListener('error', onError);
        restoreMute();
        if (this._cleanupActiveLoad === cleanup) {
          this._cleanupActiveLoad = null;
        }
      };
      this._cleanupActiveLoad = cleanup;

      const applyStartTime = () => {
        if (startTime > 0 && !isNaN(this.audio.duration) && startTime < this.audio.duration) {
          try {
            if (Math.abs(this.audio.currentTime - startTime) > 0.5) {
              this.audio.currentTime = startTime;
            }
          } catch (e) {}
        }
      };

      const onLoadedMetadata = () => {
        if (this.activeLoadId !== currentLoadId) return;
        applyStartTime();
      };

      const onCanPlay = () => {
        if (this.activeLoadId !== currentLoadId) return;
        applyStartTime();
        cleanup();
        this.rejectActiveLoad = null;
        this._isTransitioning = false;
        resolve();
      };

      const onError = () => {
        if (this.activeLoadId !== currentLoadId) return;
        cleanup();
        this.rejectActiveLoad = null;
        this._isTransitioning = false;
        const err = this.audio.error;
        reject(new Error(err ? `Error ${err.code}: ${err.message || 'Failed to load audio stream'}` : 'Failed to load audio stream'));
      };

      this.audio.addEventListener('loadedmetadata', onLoadedMetadata);
      this.audio.addEventListener('canplay', onCanPlay);
      this.audio.addEventListener('error', onError);

      this.audio.src = manifestUrl;

      if (autoPlay) {
        // Unlock audio element synchronously during user gesture
        this.resumeContext();
        const unlockPromise = this.audio.play();
        if (unlockPromise && typeof unlockPromise.catch === 'function') {
          unlockPromise.catch((e) => {
            if (e.name !== 'AbortError' && this.activeLoadId === currentLoadId) {
              console.warn('[AudioPlayer] Unlock play deferred/blocked:', e.name || e.message);
            }
          });
        }
      }

      timeoutId = setTimeout(() => {
        if (this.activeLoadId === currentLoadId) {
          cleanup();
          this.rejectActiveLoad = null;
          this._isTransitioning = false;
          reject(new Error('Audio stream buffering timed out after 30 seconds'));
        }
      }, 30000);
    });
  }

  play() {
    if (this.isAborted) return Promise.resolve();

    // Always ensure AudioContext is running (even if audio element is already unpaused)
    this.resumeContext();

    if (this.audio && !this.audio.paused) {
      return Promise.resolve();
    }

    const playPromise = this.audio.play();
    if (playPromise !== undefined) {
      return playPromise.catch(e => {
        if (e.name !== 'AbortError') {
          this._isTransitioning = false;
          this.pause();
          if (this.onError) this.onError(e);
        }
        throw e;
      });
    }
    return Promise.resolve();
  }

  pause() {
    this._isTransitioning = false;
    if (this.audio) {
      this.audio.pause();
    }
  }

  stop() {
    this.activeLoadId = null;
    this._isTransitioning = false;
    this.isPlaying = false;
    this._stopVisualizerLoop();
    this._abortPendingLoad();

    if (this.audio) {
      this.audio.muted = false;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.currentTime = 0;
      this.audio.load();
    }
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }
  }

  seek(time) {
    if (this.audio && !isNaN(time) && isFinite(time)) {
      try {
        const clamped = Math.max(0, time);
        this.audio.currentTime = clamped;
      } catch (e) {}
    }
  }

  async playNotification(url = '/assets/noti.mp3') {
    if (!this.audioContext || this.isAborted) return;
    try {
      if (this.audioContext.state !== 'running') {
        await this.audioContext.resume().catch(() => {});
      }
      if (!this._notiBuffer) {
        const response = await fetch(url);
        const arrayBuffer = await response.arrayBuffer();
        this._notiBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
      }
      const source = this.audioContext.createBufferSource();
      source.buffer = this._notiBuffer;
      const gainNode = this.audioContext.createGain();
      gainNode.gain.value = 0.5;
      source.connect(gainNode);
      gainNode.connect(this.audioContext.destination);
      source.start(0);
    } catch (e) {}
  }

  destroy() {
    this.isAborted = true;
    this.activeLoadId = null;
    this._isTransitioning = false;
    this._stopVisualizerLoop();
    this.visualizers = [];
    this.timeListeners = [];
    this._abortPendingLoad();
    this.pause();

    if (this.audio) {
      this.audio.muted = false;
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }
    if (this.audioContext && this.audioContext.state !== 'closed') {
      try {
        this.audioContext.close();
      } catch (e) {}
    }
  }
}
