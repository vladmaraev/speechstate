import { createActor, setup, waitFor } from "xstate";
import { afterEach, expect, test, vi } from "vitest";

const rtc = vi.hoisted(() => {
  const peers: any[] = [];
  const sockets: any[] = [];
  const sentEvents: any[] = [];
  const mediaTrack = { stop: vi.fn() };
  const stream = {
    getTracks: () => [mediaTrack],
    getAudioTracks: () => [mediaTrack],
  };

  class FakeDataChannel extends EventTarget {
    readyState = "connecting";
    onmessage: ((event: MessageEvent) => void) | null = null;

    send(raw: string) {
      const event = JSON.parse(raw);
      sentEvents.push(event);
      if (event.type === "response.create") {
        setTimeout(() => this.receive({ type: "response.created" }), 0);
        setTimeout(() => this.receive({ type: "response.done" }), 10);
      } else if (event.type === "session.update") {
        setTimeout(() => this.receive({ type: "session.updated" }), 0);
      }
    }

    receive(event: any) {
      const message = new MessageEvent("message", {
        data: JSON.stringify(event),
      });
      this.onmessage?.(message);
      this.dispatchEvent(message);
    }

    open() {
      this.readyState = "open";
      this.dispatchEvent(new Event("open"));
    }

    close() {
      this.readyState = "closed";
      this.dispatchEvent(new Event("close"));
    }
  }

  class FakePeerConnection extends EventTarget {
    iceGatheringState = "complete";
    localDescription?: RTCSessionDescriptionInit;
    ontrack: ((event: RTCTrackEvent) => void) | null = null;
    dataChannel?: FakeDataChannel;
    addTrack = vi.fn();
    addTransceiver = vi.fn();
    setRemoteDescription = vi.fn(async () => this.dataChannel?.open());
    close = vi.fn();

    constructor() {
      super();
      peers.push(this);
    }

    createDataChannel(label: string) {
      expect(label).toBe("voice-live-events");
      this.dataChannel = new FakeDataChannel();
      return this.dataChannel as unknown as RTCDataChannel;
    }

    async createOffer() {
      return { type: "offer", sdp: "fake-sdp-offer" } as RTCSessionDescriptionInit;
    }

    async setLocalDescription(description: RTCSessionDescriptionInit) {
      this.localDescription = description;
    }
  }

  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    sent: any[] = [];

    constructor(readonly url: string) {
      super();
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
      });
    }

    send(raw: string) {
      const event = JSON.parse(raw);
      this.sent.push(event);
      if (event.type === "rtc.call.sdp.create") {
        queueMicrotask(() => {
          this.receive({
            type: "rtc.call.sdp.created",
            sdp_answer: "fake-sdp-answer",
          });
          if (sockets.length > 1) queueMicrotask(() => this.close());
        });
      } else if (event.type === "session.update") {
        queueMicrotask(() => this.receive({ type: "session.updated" }));
      } else if (event.type === "response.create") {
        setTimeout(() => this.receive({ type: "response.created" }), 0);
        setTimeout(() => this.receive({ type: "response.done" }), 10);
      }
    }

    receive(event: any) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(event) }),
      );
    }

    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  return {
    peers,
    sockets,
    sentEvents,
    mediaTrack,
    stream,
    FakePeerConnection,
    FakeWebSocket,
  };
});

import { speechstate } from "../src/speechstate";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rtc.peers.length = 0;
  rtc.sockets.length = 0;
  rtc.sentEvents.length = 0;
  rtc.mediaTrack.stop.mockClear();
});

test("speechstate uses Voice Live WebRTC for synthesis and recognition", async () => {
  const tokenFetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      token: "short-lived-test-token",
      expiresOnTimestamp: Date.now() + 3_600_000,
    }),
  }));
  const audioElement = document.createElement("audio");
  const playAudio = vi.spyOn(audioElement, "play").mockResolvedValue();
  vi.stubGlobal("fetch", tokenFetch);
  vi.stubGlobal("WebSocket", rtc.FakeWebSocket);
  vi.stubGlobal("RTCPeerConnection", rtc.FakePeerConnection);
  vi.stubGlobal("crypto", { randomUUID: () => "test-client-request-id" });
  vi.spyOn(document, "createElement").mockReturnValue(audioElement);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn(async () => rtc.stream) },
  });

  const hostMachine = setup({
    types: {} as {
      context: {
        speechRef: any;
        ready: boolean;
        recognized?: string;
        listenComplete: boolean;
        speakComplete: boolean;
      };
      events: { type: string; value?: any };
    },
    actions: {
      saveRecognition: ({ context, event }) => {
        context.recognized = event.value[0].utterance;
      },
    },
  }).createMachine({
    context: ({ spawn }) => ({
      speechRef: spawn(speechstate, {
        input: {
          bargeIn: false,
          voiceLive: {
            endpoint: "https://example.cognitiveservices.azure.com",
            tokenUrl: "/api/voice-live/token",
            model: "gpt-realtime-mini",
          },
        },
      }),
      ready: false,
      listenComplete: false,
      speakComplete: false,
    }),
    on: {
      ASRTTS_READY: { actions: ({ context }) => (context.ready = true) },
      RECOGNISED: { actions: "saveRecognition" },
      LISTEN_COMPLETE: {
        actions: ({ context }) => (context.listenComplete = true),
      },
      SPEAK_COMPLETE: {
        actions: ({ context }) => (context.speakComplete = true),
      },
    },
  });

  const actor = createActor(hostMachine).start();
  const speechRef = actor.getSnapshot().context.speechRef;
  speechRef.send({ type: "PREPARE" });
  await waitFor(actor, (snapshot) => snapshot.context.ready, { timeout: 2_000 });

  expect(rtc.sockets).toHaveLength(1);
  const ttsUrl = new URL(rtc.sockets[0].url);
  expect(ttsUrl.pathname).toBe("/voice-live/realtime/calls");
  expect(ttsUrl.searchParams.get("api-version")).toBe("2026-07-15");
  expect(ttsUrl.searchParams.get("model")).toBe("gpt-realtime-mini");
  expect(ttsUrl.searchParams.get("authorization")).toBe(
    "Bearer short-lived-test-token",
  );
  expect(rtc.sockets[0].sent[0]).toEqual(
    expect.objectContaining({
      type: "rtc.call.sdp.create",
      sdp_offer: "fake-sdp-offer",
      session: expect.objectContaining({ modalities: ["text", "audio"] }),
    }),
  );
  expect(rtc.peers[0].addTransceiver).toHaveBeenCalledWith("audio", {
    direction: "recvonly",
  });
  expect(tokenFetch).toHaveBeenCalledWith(
    "/api/voice-live/token",
    expect.objectContaining({
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    }),
  );

  speechRef.send({
    type: "SPEAK",
    value: {
      utterance: "Hello, Voice Live.",
      voice: "en-US-EmmaMultilingualNeural",
    },
  });
  await waitFor(actor, (snapshot) => snapshot.context.speakComplete, {
    timeout: 2_000,
  });
  expect(rtc.sockets[0].sent[2]).toEqual({
    type: "response.create",
    response: {
      pre_generated_assistant_message: {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Hello, Voice Live." }],
      },
    },
  });
  expect(rtc.sockets[0].sent[1]).toEqual(
    expect.objectContaining({
      type: "session.update",
      session: expect.objectContaining({
        voice: expect.objectContaining({ name: "en-US-EmmaMultilingualNeural" }),
      }),
    }),
  );
  expect(playAudio).toHaveBeenCalled();

  speechRef.send({ type: "LISTEN", value: { locale: "en-US", hints: ["Voice Live"] } });
  await waitFor(actor, () => rtc.peers.length === 2, { timeout: 2_000 });
  const asrPeer = rtc.peers[1];
  expect(asrPeer.addTrack).toHaveBeenCalledWith(rtc.mediaTrack, rtc.stream);
  expect(asrPeer.addTransceiver).not.toHaveBeenCalled();
  expect(tokenFetch).toHaveBeenCalledTimes(2);
  expect(rtc.sockets[1].sent[0]).toEqual(
    expect.objectContaining({
      type: "rtc.call.sdp.create",
      session: expect.objectContaining({
        input_audio_transcription: expect.objectContaining({
          model: "whisper-1",
          language: "en-US",
          phrase_list: ["Voice Live"],
        }),
        turn_detection: expect.objectContaining({
          type: "server_vad",
          create_response: false,
        }),
      }),
    }),
  );

  asrPeer.dataChannel!.receive({
    type: "input_audio_buffer.speech_started",
  });
  asrPeer.dataChannel!.receive({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Recognized by Voice Live.",
  });
  await waitFor(actor, (snapshot) => !!snapshot.context.recognized, {
    timeout: 2_000,
  });
  expect(actor.getSnapshot().context.recognized).toBe(
    "Recognized by Voice Live",
  );
  await waitFor(actor, (snapshot) => snapshot.context.listenComplete, {
    timeout: 2_000,
  });
  expect(rtc.mediaTrack.stop).toHaveBeenCalled();

  actor.stop();
});
