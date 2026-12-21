import type { VoiceLiveSettings } from "./types";

export interface VoiceLiveEvent {
  type: string;
  [key: string]: unknown;
}

export interface VoiceLiveRTCSession {
  sendEvent(event: VoiceLiveEvent): Promise<void>;
  updateSession(session: Record<string, unknown>): Promise<void>;
  subscribe(handler: (event: VoiceLiveEvent) => void): { close(): void };
  stopMicrophone(): void;
  play(): Promise<void>;
  pause(): void;
  dispose(): Promise<void>;
}

export interface OpenVoiceLiveRTCOptions {
  settings?: VoiceLiveSettings;
  session: Record<string, unknown>;
  microphone?: boolean;
  receiveAudio?: boolean;
}

const VOICE_LIVE_API_VERSION = "2026-07-15";
const SIGNALING_TIMEOUT_MS = 15_000;
const DATA_CHANNEL_TIMEOUT_MS = 15_000;

export async function openVoiceLiveRTCSession({
  settings,
  session: initialSession,
  microphone = false,
  receiveAudio = false,
}: OpenVoiceLiveRTCOptions): Promise<VoiceLiveRTCSession> {
  if (!settings?.endpoint || !settings.tokenUrl) {
    throw new Error(
      "Voice Live requires voiceLive.endpoint and voiceLive.tokenUrl",
    );
  }

  const token = await fetchVoiceLiveToken(settings.tokenUrl);
  const peer = new RTCPeerConnection();
  const eventsChannel = peer.createDataChannel("voice-live-events");
  const audioElement = receiveAudio ? createAudioElement() : undefined;
  let microphoneStream: MediaStream | undefined;
  let signaling: WebSocket | undefined;
  let disposed = false;
  let currentSessionConfig = JSON.stringify(initialSession);
  const listeners = new Set<(event: VoiceLiveEvent) => void>();

  const emit = (event: VoiceLiveEvent) => {
    for (const listener of listeners) listener(event);
  };

  const handleSignalingMessage = (message: MessageEvent) => {
    let event: VoiceLiveEvent;
    try {
      event = JSON.parse(String(message.data)) as VoiceLiveEvent;
    } catch (error) {
      console.error("[Voice Live] unable to parse signaling event", error);
      return;
    }
    console.debug("[Voice Live] received signaling event", event.type);
    emit(event);
  };

  const onDataChannelMessage = (message: MessageEvent) => {
    let event: VoiceLiveEvent;
    try {
      event = JSON.parse(String(message.data)) as VoiceLiveEvent;
    } catch (error) {
      console.error("[Voice Live] unable to parse data-channel event", error);
      return;
    }
    console.debug("[Voice Live] received event", event.type);
    emit(event);
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    microphoneStream?.getTracks().forEach((track) => track.stop());
    eventsChannel.close();
    peer.close();
    if (signaling && signaling.readyState < WebSocket.CLOSING) {
      signaling.close();
    }
    if (audioElement) {
      audioElement.pause();
      audioElement.srcObject = null;
      audioElement.remove();
    }
    listeners.clear();
  };

  const sendClientEvent = async (event: VoiceLiveEvent) => {
    if (disposed) throw new Error("Voice Live session is closed");
    if (signaling?.readyState === WebSocket.OPEN) {
      console.debug("[Voice Live] sending signaling event", event.type);
      signaling.send(JSON.stringify(event));
      return;
    }
    if (eventsChannel.readyState === "open") {
      console.debug("[Voice Live] sending data-channel event", event.type);
      eventsChannel.send(JSON.stringify(event));
      return;
    }
    throw new Error("Voice Live control and data channels are not open");
  };

  try {
    if (microphone) {
      microphoneStream = await navigator.mediaDevices.getUserMedia({
        audio: { autoGainControl: false },
      });
      microphoneStream.getAudioTracks().forEach((track) => {
        peer.addTrack(track, microphoneStream!);
      });
    }
    if (receiveAudio) peer.addTransceiver("audio", { direction: "recvonly" });

    peer.ontrack = (event) => {
      if (!audioElement) return;
      console.debug("[Voice Live] remote audio track received", {
        kind: event.track.kind,
        readyState: event.track.readyState,
      });
      audioElement.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void audioElement.play().catch((error) => {
        console.warn("[Voice Live] browser audio playback needs user interaction", error);
      });
    };
    eventsChannel.onmessage = onDataChannelMessage;
    eventsChannel.addEventListener("open", () => {
      console.debug("[Voice Live] events data channel open");
    });

    signaling = new WebSocket(createSignalingUrl(settings, token));
    await waitForSocketOpen(signaling);
    signaling.addEventListener("message", handleSignalingMessage);
    signaling.addEventListener("error", (event) => {
      console.warn("[Voice Live] signaling WebSocket error", event);
    });
    signaling.addEventListener("close", (event) => {
      if (!disposed) {
        const closeEvent = event as CloseEvent;
        console.info("[Voice Live] signaling closed after SDP negotiation", {
          code: closeEvent.code,
          reason: closeEvent.reason,
          wasClean: closeEvent.wasClean,
        });
      }
    });
    eventsChannel.addEventListener("error", () =>
      emit({ type: "error", error: "Voice Live events data channel error" }),
    );
    eventsChannel.addEventListener("close", () => {
      if (!disposed) {
        emit({ type: "error", error: "Voice Live events data channel closed" });
      }
    });
    peer.addEventListener("connectionstatechange", () => {
      console.debug("[Voice Live] peer connection state", peer.connectionState);
      if (peer.connectionState === "failed") {
        emit({ type: "error", error: "Voice Live WebRTC connection failed" });
      }
    });

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await waitForIceGathering(peer);

    const answerPromise = waitForSdpAnswer(signaling);
    signaling.send(
      JSON.stringify({
        type: "rtc.call.sdp.create",
        sdp_offer: peer.localDescription?.sdp,
        session: initialSession,
      }),
    );
    const answer = await answerPromise;
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
    await waitForDataChannel(eventsChannel);
    console.debug("[Voice Live] SDP negotiation complete", {
      dataChannelState: eventsChannel.readyState,
      peerConnectionState: peer.connectionState,
    });

    return {
      sendEvent: sendClientEvent,
      updateSession: async (session) => {
        const requestedConfig = JSON.stringify(session);
        if (requestedConfig === currentSessionConfig) return;
        console.debug("[Voice Live] updating session voice", session);
        await sendClientEvent({ type: "session.update", session });
        currentSessionConfig = requestedConfig;
      },
      subscribe: (handler) => {
        listeners.add(handler);
        return { close: () => listeners.delete(handler) };
      },
      stopMicrophone: () => {
        microphoneStream?.getTracks().forEach((track) => track.stop());
        microphoneStream = undefined;
      },
      play: async () => {
        if (audioElement) await audioElement.play();
      },
      pause: () => audioElement?.pause(),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function fetchVoiceLiveToken(tokenUrl: string): Promise<string> {
  const response = await fetch(tokenUrl, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(
      `Voice Live token request failed with status ${response.status} ${response.statusText} at ${response.url} (${response.headers.get("content-type") || "unknown content type"})`,
    );
  }

  const body = (await response.json()) as {
    token?: string;
    expiresOnTimestamp?: number;
  };
  if (
    !body.token ||
    !Number.isFinite(body.expiresOnTimestamp) ||
    body.expiresOnTimestamp! <= Date.now()
  ) {
    throw new Error(
      "Voice Live token endpoint must return token and expiresOnTimestamp",
    );
  }
  return body.token;
}

function createSignalingUrl(settings: VoiceLiveSettings, token: string): string {
  const endpoint = new URL(settings.endpoint);
  if (endpoint.protocol === "https:") endpoint.protocol = "wss:";
  else if (endpoint.protocol === "http:") endpoint.protocol = "ws:";
  if (endpoint.protocol !== "wss:" && endpoint.protocol !== "ws:") {
    throw new Error("Voice Live endpoint must use HTTP(S) or WebSocket(S)");
  }
  endpoint.pathname = "/voice-live/realtime/calls";
  endpoint.search = "";
  endpoint.hash = "";
  endpoint.searchParams.set("api-version", VOICE_LIVE_API_VERSION);
  endpoint.searchParams.set("model", settings.model || "gpt-realtime-mini");
  endpoint.searchParams.set(
    "client-request-id",
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  // Browser WebSocket APIs cannot set Authorization headers.
  endpoint.searchParams.set("authorization", `Bearer ${token}`);
  return endpoint.toString();
}

function createAudioElement(): HTMLAudioElement {
  const element = document.createElement("audio");
  element.autoplay = true;
  element.setAttribute("playsinline", "");
  element.style.display = "none";
  (document.body ?? document.documentElement).appendChild(element);
  return element;
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out connecting to Voice Live signaling"));
    }, SIGNALING_TIMEOUT_MS);
    const cleanup = () => {
      window.clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Unable to connect to Voice Live signaling"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Voice Live signaling closed before connecting"));
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
    socket.addEventListener("close", onClose, { once: true });
  });
}

function waitForIceGathering(peer: RTCPeerConnection): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out gathering WebRTC ICE candidates"));
    }, SIGNALING_TIMEOUT_MS);
    const cleanup = () => {
      window.clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", onStateChange);
    };
    const onStateChange = () => {
      if (peer.iceGatheringState === "complete") {
        cleanup();
        resolve();
      }
    };
    peer.addEventListener("icegatheringstatechange", onStateChange);
  });
}

function waitForSdpAnswer(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for Voice Live SDP answer"));
    }, SIGNALING_TIMEOUT_MS);
    const cleanup = () => {
      window.clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const onMessage = (message: MessageEvent) => {
      let event: VoiceLiveEvent;
      try {
        event = JSON.parse(String(message.data)) as VoiceLiveEvent;
      } catch {
        return;
      }
      if (event.type === "rtc.call.sdp.created" && event.sdp_answer) {
        cleanup();
        resolve(String(event.sdp_answer));
      } else if (event.type === "rtc.call.error" || event.type === "error") {
        cleanup();
        reject(new Error(`Voice Live call setup failed: ${JSON.stringify(event)}`));
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error("Voice Live signaling failed during SDP exchange"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Voice Live signaling closed during SDP exchange"));
    };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError, { once: true });
    socket.addEventListener("close", onClose, { once: true });
  });
}

function waitForDataChannel(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out opening Voice Live events data channel"));
    }, DATA_CHANNEL_TIMEOUT_MS);
    const cleanup = () => {
      window.clearTimeout(timer);
      channel.removeEventListener("open", onOpen);
      channel.removeEventListener("error", onError);
      channel.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("Voice Live events data channel failed"));
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Voice Live events data channel closed before opening"));
    };
    channel.addEventListener("open", onOpen, { once: true });
    channel.addEventListener("error", onError, { once: true });
    channel.addEventListener("close", onClose, { once: true });
  });
}
