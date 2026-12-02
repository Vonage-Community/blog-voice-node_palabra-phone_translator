import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { Chunker, PALABRA_CHUNK_BYTES, SAMPLE_RATE } from './audio.js';

const STARTUP_TIMEOUT_MS = 15_000;

// One Palabra speech-to-speech stream, translating a single caller in one direction.
export class PalabraStream {
  constructor({ apiKey, sourceLanguage, targetLanguage, onAudio, label }) {
    this.apiKey = apiKey;
    this.sourceLanguage = sourceLanguage;
    this.targetLanguage = targetLanguage;
    this.onAudio = onAudio;
    this.label = label;
    this.chunker = new Chunker(PALABRA_CHUNK_BYTES);
    this.delays = new Map(); // transcription ID -> timings, for the delay log
    this.ready = false;
    this.pending = []; // audio that arrives before the task is running
  }

  // Resolves once Palabra confirms the translation task is running.
  start() {
    // The random path segment lets Palabra spread connections across its servers.
    const url = `wss://streaming.palabra.ai/streaming-api/${randomUUID()}`
      + '/v1/speech-to-speech/stream';
    // The API key goes in a header rather than the URL, so it never shows up in logs.
    this.ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.apiKey}` } });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Palabra did not start in time')),
        STARTUP_TIMEOUT_MS,
      );

      this.ws.on('open', () => this.ws.send(JSON.stringify(this.taskSettings())));

      this.ws.on('message', (raw) => {
        let message;
        let data;
        try {
          message = JSON.parse(raw.toString());
          // Palabra sometimes sends `data` as a JSON string instead of an object.
          data = typeof message.data === 'string' ? JSON.parse(message.data) : message.data;
        } catch {
          return;
        }

        switch (message.message_type) {
          case 'task_status':
            if (data.command === 'set_task' && data.task_status === 'running' && !this.ready) {
              this.ready = true;
              clearTimeout(timer);
              // Palabra handles a few seconds of backlog, so nothing said during startup is lost.
              for (const chunk of this.pending) this.sendChunk(chunk);
              this.pending = [];
              resolve();
            }
            break;
          case 'output_audio_data':
            this.trackDelay(data.transcription_id, { firstAudioAt: Date.now() });
            this.onAudio(Buffer.from(data.data, 'base64'), data.transcription_id);
            break;
          case 'validated_transcription': {
            const { language, text, segments, transcription_id: id } = data.transcription;
            console.log(`[${this.label}] ${language}: ${text}`);
            // end_timestamp is when the speaker stopped, in seconds since the epoch.
            const endedAt = segments?.at(-1)?.end_timestamp;
            if (endedAt) this.trackDelay(id, { speechEndedAt: endedAt * 1000 });
            break;
          }
          case 'translated_transcription': {
            const { language, text } = data.transcription;
            console.log(`[${this.label}] ${language}: ${text}`);
            break;
          }
          case 'warning':
            console.warn(`[${this.label}] Palabra warning: ${data.code}`);
            break;
          case 'error':
            console.error(`[${this.label}] Palabra error: ${data.code} ${data.desc ?? ''}`);
            if (!this.ready) {
              clearTimeout(timer);
              reject(new Error(data.code));
            }
            break;
        }
      });

      this.ws.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });

      this.ws.on('close', () => {
        if (this.ready) console.log(`[${this.label}] Palabra stream closed`);
        this.ready = false;
      });
    });
  }

  // Logs how long each sentence took: from the speaker going quiet to the first translated audio.
  // With Delta2, audio can start before the sentence ends, so the delay can be negative.
  trackDelay(id, { firstAudioAt, speechEndedAt }) {
    if (!id) return;
    const entry = this.delays.get(id) ?? {};
    if (entry.logged) return;
    // Keep the first value of each, so only the first audio chunk of a sentence counts.
    entry.firstAudioAt ??= firstAudioAt;
    entry.speechEndedAt ??= speechEndedAt;
    this.delays.set(id, entry);
    if (entry.firstAudioAt && entry.speechEndedAt) {
      const seconds = ((entry.firstAudioAt - entry.speechEndedAt) / 1000).toFixed(1);
      console.log(`[${this.label}] delay: ${seconds} s from end of speech to translated audio`);
      entry.logged = true;
    }
  }

  taskSettings() {
    return {
      message_type: 'set_task',
      data: {
        input_stream: {
          content_type: 'audio',
          source: { type: 'ws', format: 'pcm_s16le', sample_rate: SAMPLE_RATE, channels: 1 },
        },
        // Palabra's output is always 24 kHz mono, which matches the Vonage WebSocket.
        output_stream: { content_type: 'audio', target: { type: 'ws', format: 'pcm_s16le' } },
        // Palabra's recommended Delta2 settings. Delta2 manages its own queue of translated
        // speech, so the task leaves out queue levels and sends only the recommended tempo.
        pipeline: {
          transcription: { source_language: this.sourceLanguage },
          translations: [{
            target_language: this.targetLanguage,
            // Delta2 translates while the person is still talking, instead of waiting for the
            // end of each sentence. It accepts fewer languages, and Palabra rejects the task if
            // yours isn't one.
            translation_model: 'delta2',
            speech_generation: { voice_cloning: false, voice_id: 'default_low' },
          }],
          translation_queue_configs: {
            global: { min_tempo: 0.9, base_tempo: 1.1, max_tempo: 1.3 },
          },
          allowed_message_types: [
            'translated_transcription',
            'partial_transcription',
            'partial_translated_transcription',
            'validated_transcription',
          ],
        },
      },
    };
  }

  // Vonage sends audio in real time, so 320 ms chunks reach Palabra at the pace it expects.
  sendAudio(frame) {
    for (const chunk of this.chunker.push(frame)) {
      if (this.ready) this.sendChunk(chunk);
      else this.pending.push(chunk);
    }
  }

  sendChunk(chunk) {
    this.send({ message_type: 'input_audio_data', data: { data: chunk.toString('base64') } });
  }

  // The call is over, so nobody will hear the rest of the translation. force: true stops
  // Palabra right away instead of finishing the phrase, which would only add billed time.
  stop() {
    this.send({ message_type: 'end_task', data: { force: true } });
    this.ws?.close();
  }

  send(message) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }
}
