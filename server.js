import { createServer } from 'node:http';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { Vonage } from '@vonage/server-sdk';
import { Chunker, FRAME_BYTES, mixFrames, ringbackFrame } from './audio.js';
import { PalabraStream } from './palabra.js';

const required = ['VONAGE_APPLICATION_ID', 'VONAGE_PRIVATE_KEY_PATH', 'VONAGE_NUMBER',
  'DESTINATION_NUMBER', 'PALABRA_API_KEY'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(', ')}. See .env.example.`);
  process.exit(1);
}

const {
  VONAGE_APPLICATION_ID, VONAGE_PRIVATE_KEY_PATH, VONAGE_NUMBER, DESTINATION_NUMBER,
  PALABRA_API_KEY, CALLER_LANGUAGE = 'es', DESTINATION_LANGUAGE = 'en', PORT = 3000,
} = process.env;
const ORIGINAL_VOICE_GAIN = Number(process.env.ORIGINAL_VOICE_GAIN ?? 0);

// Keeps at most 30 seconds of translated audio waiting per listener, in case playback falls behind.
const MAX_QUEUED_FRAMES = 1_500;
const ENDED_STATUSES = ['completed', 'failed', 'rejected', 'busy', 'cancelled', 'timeout',
  'unanswered'];

const vonage = new Vonage({
  applicationId: VONAGE_APPLICATION_ID,
  privateKey: VONAGE_PRIVATE_KEY_PATH,
});

// Palabra disconnects a stream after 10 seconds without audio, so the destination's stream gets
// silence until that phone answers.
const SILENT_FRAME = Buffer.alloc(FRAME_BYTES);

// Each call has two legs: the person who dialed in ("caller") and the person we dial
// ("destination").
const calls = new Map(); // inbound call UUID -> call
const callIdByLeg = new Map(); // either leg's UUID -> inbound call UUID

function createLeg(language) {
  return {
    language,
    uuid: null,
    socket: null,
    palabra: null,
    chunker: new Chunker(FRAME_BYTES), // this person's voice, in 20 ms frames
    // Palabra's audio chunks can be any length, so translated speech is re-cut into 20 ms frames.
    translatedChunker: new Chunker(FRAME_BYTES),
    translatedFrames: [], // translated speech waiting to be played to this person
    ringbackFrameNumber: 0,
  };
}

const app = express();
app.use(express.json());

// The tunnel's hostname arrives in the Host header, so the app never needs its public URL.
const baseUrl = (req) => `https://${req.get('host')}`;
const socketUrl = (req, role, callId) => `wss://${req.get('host')}/ws/${role}/${callId}`;

function connectToWebSocket(uri) {
  return {
    action: 'connect',
    endpoint: [{ type: 'websocket', uri, 'content-type': 'audio/l16;rate=24000' }],
  };
}

// The caller hears this before the other phone rings, so it's in the caller's language.
// Add a line here for other languages; anything missing falls back to English.
const GREETINGS = {
  en: { text: 'Please wait while we connect your call.', language: 'en-US' },
  es: { text: 'Por favor, espere mientras conectamos su llamada.', language: 'es-ES' },
  he: { text: 'אנא המתינו, אנו מחברים את השיחה.', language: 'he-IL' },
  it: { text: 'Attenda, per favore. Stiamo collegando la sua chiamata.', language: 'it-IT' },
  nl: { text: 'Even geduld, we verbinden uw oproep.', language: 'nl-BE' },
  de: { text: 'Bitte warten Sie, wir verbinden Ihren Anruf.', language: 'de-DE' },
};
const greeting = GREETINGS[CALLER_LANGUAGE] ?? GREETINGS.en;

app.get('/webhooks/answer', async (req, res) => {
  const callId = req.query.uuid;
  console.log(`Call ${callId}: incoming from ${req.query.from}, dialing the destination`);
  const call = {
    id: callId,
    caller: createLeg(CALLER_LANGUAGE),
    destination: createLeg(DESTINATION_LANGUAGE),
    ended: false,
  };
  call.caller.uuid = callId;
  calls.set(callId, call);
  callIdByLeg.set(callId, callId);

  res.json([
    { action: 'talk', text: greeting.text, language: greeting.language },
    connectToWebSocket(socketUrl(req, 'caller', callId)),
  ]);

  // Palabra takes a couple of seconds to start a stream, so open the destination's stream now,
  // while their phone rings, rather than after they answer.
  openTranslation(call, call.destination);

  try {
    const { uuid } = await vonage.voice.createOutboundCall({
      to: [{ type: 'phone', number: DESTINATION_NUMBER }],
      from: { type: 'phone', number: VONAGE_NUMBER },
      answer_url: [`${baseUrl(req)}/webhooks/answer/destination/${callId}`],
      answer_method: 'GET',
      event_url: [`${baseUrl(req)}/webhooks/event`],
      // If voicemail picks up, Vonage hangs up instead of connecting the caller to a recording.
      machine_detection: 'hangup',
    });
    call.destination.uuid = uuid;
    callIdByLeg.set(uuid, callId);
  } catch (error) {
    console.error('Could not call the destination number:', error.message);
    endCall(callId);
  }
});

app.get('/webhooks/answer/destination/:callId', (req, res) => {
  res.json([connectToWebSocket(socketUrl(req, 'destination', req.params.callId))]);
});

app.post('/webhooks/event', (req, res) => {
  const { uuid, status } = req.body;
  console.log(`Call ${uuid}: ${status}`);
  if (ENDED_STATUSES.includes(status)) endCall(callIdByLeg.get(uuid));
  res.sendStatus(200);
});

const server = createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (socket, req) => {
  const [, prefix, role, callId] = new URL(req.url, 'http://localhost').pathname.split('/');
  const call = calls.get(callId);
  if (prefix !== 'ws' || !call || !['caller', 'destination'].includes(role)) {
    console.warn(`Rejected WebSocket for ${req.url}`);
    socket.close();
    return;
  }

  const leg = call[role];
  const otherLeg = role === 'caller' ? call.destination : call.caller;
  leg.socket = socket;
  console.log(`Call ${callId}: ${role} audio connected`);
  if (role === 'caller') openTranslation(call, leg);

  socket.on('message', (data, isBinary) => {
    // The first message is a JSON text event; everything after it is audio.
    if (!isBinary) return;

    for (const frame of leg.chunker.push(data)) {
      leg.palabra?.sendAudio(frame);

      // Until the other phone answers, the caller hears a ringback tone instead of silence,
      // and the destination's Palabra stream gets silence to keep it open.
      if (role === 'caller' && !otherLeg.socket) {
        socket.send(ringbackFrame(leg.ringbackFrameNumber++));
        otherLeg.palabra?.sendAudio(SILENT_FRAME);
        continue;
      }

      // This leg's audio arrives every 20 ms, so it also sets the pace for the other leg:
      // the next frame of translated speech, or this speaker's own voice at ORIGINAL_VOICE_GAIN
      // (off by default) when no translation is waiting.
      const translated = otherLeg.translatedFrames.shift();
      const gain = translated ? 0 : ORIGINAL_VOICE_GAIN;
      if (otherLeg.socket?.readyState === WebSocket.OPEN) {
        otherLeg.socket.send(mixFrames(translated, frame, gain));
      }
    }
  });

  socket.on('close', () => endCall(callId));
});

// One Palabra stream per direction: each speaker's stream plays to the other person, so each
// listener only hears the other person's translation.
function openTranslation(call, speaker) {
  const listener = speaker === call.caller ? call.destination : call.caller;
  const label = speaker === call.caller ? 'caller' : 'destination';
  speaker.palabra = new PalabraStream({
    apiKey: PALABRA_API_KEY,
    sourceLanguage: speaker.language,
    targetLanguage: listener.language,
    label,
    onAudio: (audio, transcriptionId) => {
      // Anything the caller says while the other phone rings has nobody to hear it.
      if (!listener.socket) return;
      // When a new sentence starts arriving, log how much earlier speech is still ahead of it.
      if (transcriptionId !== listener.lastTranscriptionId) {
        listener.lastTranscriptionId = transcriptionId;
        const queuedSeconds = (listener.translatedFrames.length * 0.02).toFixed(1);
        console.log(`[${label}] ${queuedSeconds} s of earlier translation still waiting to play`);
      }
      listener.translatedFrames.push(...listener.translatedChunker.push(audio));
      const excess = listener.translatedFrames.length - MAX_QUEUED_FRAMES;
      if (excess > 0) listener.translatedFrames.splice(0, excess);
    },
  });

  speaker.palabra.start()
    .then(() => console.log(`[${label}] Translating ${speaker.language} -> ${listener.language}`))
    .catch((error) => {
      // A call that ended during startup closes its streams, which isn't worth reporting.
      if (call.ended) return;
      console.error(`[${label}] Could not start translation: ${error.message}`);
      endCall(call.id);
    });
}

// Ending either leg ends the whole call, so nobody is left on a silent line.
function endCall(callId) {
  const call = calls.get(callId);
  if (!call || call.ended) return;
  call.ended = true;

  for (const leg of [call.caller, call.destination]) {
    leg.palabra?.stop();
    leg.socket?.close();
    if (leg.uuid) {
      callIdByLeg.delete(leg.uuid);
      vonage.voice.hangupCall(leg.uuid).catch(() => {
        // The leg has usually hung up already.
      });
    }
  }
  calls.delete(callId);
  console.log(`Call ${callId} ended`);
}

server.listen(PORT, () => console.log(`Listening on port ${PORT}`));
